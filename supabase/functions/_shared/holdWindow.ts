// The reservation window of a booking: how long the lesson times stay held while the customer pays.
//
// The window starts at booking.created_at, or at booking.hold_started_at when it was extended (migration 20261209160000). A
// customer who starts to pay, or who has the payment window open, keeps their times (extendBookingHold); a customer who is
// too late is told so BEFORE they pay (the hold is never revived: the times may already be somebody else's).
//
// Pure of Deno: the database client is injected.

// deno-lint-ignore no-explicit-any
type Db = any;

/** Where the window starts: the extension if there is one, else the creation time. */
export function effectiveHoldStart(createdAt?: string | null, holdStartedAt?: string | null): string | null {
  return holdStartedAt || createdAt || null;
}

/** When the hold ends (ms since the epoch), or null when it cannot be told. */
export function holdExpiresAtMs(createdAt: string | null | undefined, holdStartedAt: string | null | undefined, holdMinutes: number): number | null {
  const start = effectiveHoldStart(createdAt, holdStartedAt);
  const t = start ? Date.parse(start) : NaN;
  return Number.isFinite(t) ? t + holdMinutes * 60_000 : null;
}

export type HoldOutcome =
  | { ok: true; hold: true; expiresAt: string; extended: boolean }
  /** Nothing to hold: no lessons on this booking, or it is not waiting for payment any more. */
  | { ok: true; hold: false; reason: "no_lessons" | "not_pending" }
  | { ok: false; error: "hold_expired" };

export const HOLD_EXPIRED_MESSAGE = "Your reservation window has ended, so your lesson times were released. No payment was taken. Please pick your times again.";

/** Does this booking hold lesson times at all? (Assign-later and licence-only bookings do not.) */
async function hasLessons(client: Db, bookingId: string): Promise<boolean> {
  const { data, error } = await client.from("Schedule").select("id").eq("booking_id", bookingId).limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/**
 * Keep the lesson times of a customer who is paying (called when payment starts and every minute while the payment window is
 * open). Alive hold: moved to end `hold_payment_grace_minutes` from now, never beyond `hold_max_minutes` after the booking was
 * made. Expired hold: NOT revived.
 */
export async function extendBookingHold(client: Db, bookingId: string): Promise<HoldOutcome> {
  if (!(await hasLessons(client, bookingId))) return { ok: true, hold: false, reason: "no_lessons" };
  const { data, error } = await client.rpc("booking_extend_hold", { p_booking_id: bookingId });
  if (error) throw error;
  const out = (data ?? {}) as { ok?: boolean; error?: string; expires_at?: string; extended?: boolean };
  if (out.ok) return { ok: true, hold: true, expiresAt: String(out.expires_at), extended: out.extended === true };
  if (out.error === "hold_expired") return { ok: false, error: "hold_expired" };
  return { ok: true, hold: false, reason: "not_pending" };
}

/** Read-only: is the hold alive, and until when? (No extension.) */
export async function bookingHoldStatus(client: Db, bookingId: string, holdMinutes: number, now: Date = new Date()): Promise<HoldOutcome> {
  const { data: b, error } = await client.from("booking").select("status, created_at, hold_started_at").eq("id", bookingId).maybeSingle();
  if (error) throw error;
  if (!b || b.status !== "created") return { ok: true, hold: false, reason: "not_pending" };
  if (!(await hasLessons(client, bookingId))) return { ok: true, hold: false, reason: "no_lessons" };
  const end = holdExpiresAtMs(b.created_at, b.hold_started_at, holdMinutes);
  if (end == null || end <= now.getTime()) return { ok: false, error: "hold_expired" };
  return { ok: true, hold: true, expiresAt: new Date(end).toISOString(), extended: false };
}
