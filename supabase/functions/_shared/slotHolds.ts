// Phase 3 soft holds: a temporary, server-enforced reservation of one whole
// course plan while the customer completes their details and payment.
//
// A hold is NOT a booking. It lives in `booking_slot_holds` (see migration
// 20261127120000_booking_soft_holds.sql), never in "Schedule". Other
// customers' availability treats live holds as busy; create-booking verifies
// the hold and converts it once the real pending_payment rows exist.
//
// Pure helpers are exported separately from the database calls so the rules
// can be unit-tested without a database.

import { BookingError } from "./errors.ts";
import { assertInstructorLessonsAvailable } from "./instructorUnavailabilityGuard.ts";
import type { ScheduleBlock } from "./availability.ts";
import { timeToMinutes } from "./validation.ts";

export const SOFT_HOLD_BLOCK_STATUS = "soft_hold";

/**
 * A hold must still have at least this long to run when it is converted.
 * Conversion (reserve_booking_slots) takes well under a second; the margin
 * means a hold can never expire in the middle of a booking.
 */
export const HOLD_CONVERT_MARGIN_MS = 15_000;

const PAGE_SIZE = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SoftHoldRow {
  hold_group: string;
  client_session_id: string;
  lead_id: string | null;
  course_id: string;
  instructor_id: string;
  lesson: number;
  date: string;
  start_time: string;
  end_time: string;
  status: string;
  expires_at: string;
}

export interface PlanLessonLike {
  lesson?: number;
  date: string;
  start_time: string;
  end_time: string;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** "HH:MM" or "HH:MM:SS" -> "HH:MM". */
function hhmm(time: string): string {
  return String(time).slice(0, 5);
}

/**
 * Keep only holds that are active, not yet expired, inside the date window and
 * not owned by the caller's own session. The caller's own holds are excluded so
 * that re-selecting a time never conflicts with the customer's own earlier pick.
 */
export function filterLiveSoftHolds(
  rows: SoftHoldRow[],
  opts: { now: Date; dateFrom: string; dateTo: string; excludeSessionId?: string | null },
): SoftHoldRow[] {
  const nowMs = opts.now.getTime();
  return rows.filter((r) => {
    if (r.status !== "active") return false;
    if (!(Date.parse(r.expires_at) > nowMs)) return false;
    if (r.date < opts.dateFrom || r.date > opts.dateTo) return false;
    if (opts.excludeSessionId && r.client_session_id === opts.excludeSessionId) return false;
    return true;
  });
}

/** Live holds as engine blocks: busy for everyone except the owning session. */
export function softHoldsToBlocks(rows: SoftHoldRow[]): ScheduleBlock[] {
  return rows.map((r) => ({
    instructorId: String(r.instructor_id),
    date: String(r.date),
    startMinute: timeToMinutes(String(r.start_time)),
    endMinute: timeToMinutes(String(r.end_time)),
    status: SOFT_HOLD_BLOCK_STATUS,
    bookingCreatedAt: null,
    ownerBookingId: null,
  }));
}

/** Canonical text for a plan: same lessons, same instructor -> same string. */
export function fingerprintLessons(
  lessons: Array<{ lesson?: number; date: string; start_time: string; end_time: string; instructor_id?: string }>,
  instructorIdFallback?: string | null,
): string {
  return [...lessons]
    .map((l, i) => ({ l, i }))
    .sort((a, b) => (a.l.lesson ?? a.i + 1) - (b.l.lesson ?? b.i + 1))
    .map(({ l }) =>
      [String(l.date), hhmm(l.start_time), hhmm(l.end_time), String(l.instructor_id ?? instructorIdFallback ?? "")].join(" "),
    )
    .join("|");
}

export type HoldCheck =
  | { ok: true; holdGroup: string; expiresAt: string; lessons: SoftHoldRow[] }
  | { ok: false; code: "hold_expired" | "hold_invalid"; message: string };

/**
 * Decide whether a hold can be converted into a booking right now.
 * `rows` are every row for (hold_group, session), whatever their status.
 */
export function checkHoldForConversion(
  rows: SoftHoldRow[],
  opts: { holdGroup: string; sessionId: string; now: Date; marginMs?: number },
): HoldCheck {
  const mine = rows.filter(
    (r) => r.hold_group === opts.holdGroup && r.client_session_id === opts.sessionId,
  );
  if (mine.length === 0) {
    return {
      ok: false,
      code: "hold_invalid",
      message: "We couldn't find your held lesson times. Please pick your times again.",
    };
  }
  if (mine.some((r) => r.status === "converted")) {
    return {
      ok: false,
      code: "hold_invalid",
      message: "These lesson times have already been booked. Please start a new booking.",
    };
  }
  const margin = opts.marginMs ?? HOLD_CONVERT_MARGIN_MS;
  const earliest = Math.min(...mine.map((r) => Date.parse(r.expires_at)));
  const expired =
    mine.some((r) => r.status === "released" || r.status === "expired") ||
    !(earliest > opts.now.getTime() + margin);
  if (expired) {
    return {
      ok: false,
      code: "hold_expired",
      message: "Your 15-minute hold on these lesson times has expired. Please pick your times again.",
    };
  }
  return {
    ok: true,
    holdGroup: opts.holdGroup,
    expiresAt: new Date(earliest).toISOString(),
    lessons: [...mine].sort((a, b) => a.lesson - b.lesson),
  };
}

/**
 * The plan the customer is paying for must be exactly the plan they held.
 * Throws 409 hold_invalid otherwise (create-booking then rolls back its rows).
 */
export function assertHoldMatchesPlan(
  holdLessons: SoftHoldRow[],
  planLessons: PlanLessonLike[],
  instructorId: string | null,
): void {
  const held = fingerprintLessons(holdLessons);
  const plan = fingerprintLessons(
    planLessons.map((l, i) => ({ ...l, lesson: l.lesson ?? i + 1, instructor_id: instructorId ?? "" })),
  );
  if (held !== plan) {
    throw new BookingError(
      409,
      "hold_invalid",
      "Your held lesson times no longer match this schedule. Please pick your times again.",
    );
  }
}

/**
 * Holds (of other customers) that overlap lessons a booking has just reserved.
 *
 * reserve_booking_slots does not read holds, so a hold placed between the booking's
 * availability check and its reservation is not seen by the reservation. Once the
 * rows are reserved, any such hold that is still live must have been placed BEFORE
 * the reservation (a later hold is refused by the hold RPC, which checks Schedule
 * under the same lock). The booking then backs off, so the hold's promise stands.
 * Same overlap rule as create_booking_slot_hold: same instructor and date, buffered
 * by the travel gap.
 */
export function findHoldConflicts(
  slots: Array<{ date: string; start_time: string; end_time: string; instructor_id: string }>,
  holds: SoftHoldRow[],
  gapMinutes: number,
): SoftHoldRow[] {
  const gap = Math.max(0, Math.floor(Number(gapMinutes) || 0));
  return holds.filter((h) => {
    const hs = timeToMinutes(hhmm(h.start_time));
    const he = timeToMinutes(hhmm(h.end_time));
    if (!Number.isFinite(hs) || !Number.isFinite(he)) return true; // unreadable hold time: treat as busy
    return slots.some((s) => {
      if (String(s.instructor_id) !== String(h.instructor_id) || String(s.date) !== String(h.date)) return false;
      const ss = timeToMinutes(hhmm(s.start_time));
      const se = timeToMinutes(hhmm(s.end_time));
      if (!Number.isFinite(ss) || !Number.isFinite(se)) return true;
      return hs - gap < se && ss < he + gap;
    });
  });
}

/** Fetch every live hold in the window (paged), excluding one session. */
export async function fetchLiveSoftHolds(
  client: any,
  dateFrom: string,
  dateTo: string,
  excludeSessionId: string | null,
  now: Date = new Date(),
): Promise<SoftHoldRow[]> {
  const rows: SoftHoldRow[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let q = client
      .from("booking_slot_holds")
      .select(
        "hold_group, client_session_id, lead_id, course_id, instructor_id, lesson, date, start_time, end_time, status, expires_at",
      )
      .eq("status", "active")
      .gt("expires_at", now.toISOString())
      .gte("date", dateFrom)
      .lte("date", dateTo)
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (excludeSessionId) q = q.neq("client_session_id", excludeSessionId);
    const { data, error } = await q;
    if (error) throw error;
    rows.push(...((data ?? []) as SoftHoldRow[]));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return filterLiveSoftHolds(rows, { now, dateFrom, dateTo, excludeSessionId });
}

/** Every row for one hold group owned by one session, any status. */
export async function fetchHoldRows(
  client: any,
  holdGroup: string,
  sessionId: string,
): Promise<SoftHoldRow[]> {
  const { data, error } = await client
    .from("booking_slot_holds")
    .select(
      "hold_group, client_session_id, lead_id, course_id, instructor_id, lesson, date, start_time, end_time, status, expires_at",
    )
    .eq("hold_group", holdGroup)
    .eq("client_session_id", sessionId);
  if (error) throw error;
  return (data ?? []) as SoftHoldRow[];
}

import { assertLeadHasNoFunnelPurchase } from "./funnelPurchase.ts";

const LEAD_REQUIRED_MESSAGE = "Share your name, mobile number and email to hold these lesson times.";

/**
 * The lead behind a session. A hold can only be placed for a captured lead: the
 * session must be linked to a lead, and that lead must exist in funnel_leads.
 */
export async function resolveSessionLead(client: any, sessionId: unknown): Promise<string> {
  if (!isUuid(sessionId)) {
    throw new BookingError(
      422,
      "validation_error",
      "We couldn't identify your session. Please refresh the page and try again.",
    );
  }
  const { data, error } = await client
    .from("lead_sessions")
    .select("lead_id")
    .eq("client_session_id", sessionId)
    .maybeSingle();
  if (error) throw error;
  const leadId = (data as { lead_id?: string | null } | null)?.lead_id ?? null;
  if (!leadId || !isUuid(leadId)) {
    throw new BookingError(422, "lead_required", LEAD_REQUIRED_MESSAGE);
  }
  const { data: lead, error: leadError } = await client
    .from("funnel_leads")
    .select("id")
    .eq("id", leadId)
    .maybeSingle();
  if (leadError) throw leadError;
  if (!lead) {
    throw new BookingError(422, "lead_required", LEAD_REQUIRED_MESSAGE);
  }
  await assertLeadHasNoFunnelPurchase(client, leadId);
  return String(leadId);
}

/**
 * A hold belongs to the lead it was placed for. Returns true only when every
 * hold row carries the session's CURRENT lead. Refuses when the lead is missing
 * or any row has no lead (e.g. the lead row was deleted).
 */
export function holdBelongsToLead(rows: SoftHoldRow[], currentLeadId: string | null): boolean {
  if (!currentLeadId || rows.length === 0) return false;
  return rows.every((r) => r.lead_id != null && String(r.lead_id) === String(currentLeadId));
}

export type CreateHoldResult =
  | { ok: true; holdGroup: string; expiresAt: string; holdMinutes: number; reused: boolean }
  | { ok: false; code: "slot_conflict" | "invalid_plan"; message: string };

/** Atomically create (or re-use) a hold for one whole plan. */
export async function createSoftHold(
  client: any,
  input: {
    holdGroup: string;
    sessionId: string;
    leadId: string | null;
    courseId: string;
    instructorId: string;
    lessons: Array<{ lesson: number; date: string; start_time: string; end_time: string }>;
  },
): Promise<CreateHoldResult> {
  try {
    await assertInstructorLessonsAvailable(client, input.lessons.map((lesson) => ({ ...lesson, instructor_id: input.instructorId })));
  } catch (error) {
    if (error instanceof BookingError && error.code === "slot_conflict") {
      return { ok: false, code: "slot_conflict", message: error.message };
    }
    throw error;
  }
  const { data, error } = await client.rpc("create_booking_slot_hold", {
    p_hold_group: input.holdGroup,
    p_session: input.sessionId,
    p_lead: input.leadId,
    p_course: input.courseId,
    p_lessons: input.lessons.map((l) => ({
      lesson: l.lesson,
      date: l.date,
      start_time: hhmm(l.start_time),
      end_time: hhmm(l.end_time),
      instructor_id: input.instructorId,
    })),
  });
  if (error) throw error;
  const out = (data ?? {}) as {
    ok?: boolean;
    error?: string;
    message?: string;
    hold_group?: string;
    expires_at?: string;
    hold_minutes?: number;
    reused?: boolean;
  };
  if (!out.ok) {
    return {
      ok: false,
      code: out.error === "invalid_plan" ? "invalid_plan" : "slot_conflict",
      message: out.message || "This time was just taken. Please choose another time.",
    };
  }
  return {
    ok: true,
    holdGroup: String(out.hold_group),
    expiresAt: String(out.expires_at),
    holdMinutes: Number(out.hold_minutes) || 15,
    reused: out.reused === true,
  };
}

/** Release this session's active holds (optionally just one group). */
export async function releaseSoftHolds(
  client: any,
  sessionId: string,
  holdGroup?: string | null,
  now: Date = new Date(),
): Promise<number> {
  let q = client
    .from("booking_slot_holds")
    .update({ status: "released", released_at: now.toISOString() })
    .eq("client_session_id", sessionId)
    .eq("status", "active")
    .select("id");
  if (holdGroup) q = q.eq("hold_group", holdGroup);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []).length;
}

/** Mark a converted hold as converted (after the booking's Schedule rows exist). */
export async function markHoldConverted(
  client: any,
  holdGroup: string,
  sessionId: string,
  bookingId: string,
): Promise<number> {
  const { data, error } = await client
    .from("booking_slot_holds")
    .update({ status: "converted", converted_booking_id: bookingId })
    .eq("hold_group", holdGroup)
    .eq("client_session_id", sessionId)
    .eq("status", "active")
    .select("id");
  if (error) throw error;
  return (data ?? []).length;
}

/** Release every other active hold this session still has (after a booking). */
export async function releaseOtherSoftHolds(
  client: any,
  sessionId: string,
  keepGroup: string,
  now: Date = new Date(),
): Promise<number> {
  const { data, error } = await client
    .from("booking_slot_holds")
    .update({ status: "released", released_at: now.toISOString() })
    .eq("client_session_id", sessionId)
    .eq("status", "active")
    .neq("hold_group", keepGroup)
    .select("id");
  if (error) throw error;
  return (data ?? []).length;
}
