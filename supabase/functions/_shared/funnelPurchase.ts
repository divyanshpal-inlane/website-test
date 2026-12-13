import { BookingError } from "./errors.ts";
import { phoneVariants } from "./webRecords.ts";
import { normalizePhone } from "./validation.ts";

export const PURCHASE_COMPLETE_MESSAGE = "You have already made a purchase. Our team will contact you regarding your service. Please wait for our team to get in touch.";
export const PAID_BOOKING_STATUSES = ["payment_completed", "confirmed"];
export const PAID_DP_STATUSES = ["paid", "refunded"];
export const PAID_PRIORITY_STATUSES = ["paid", "booked", "refund_pending", "refunded"];
export type PaymentStage = "booking_paid" | "dp_paid";

export function isPaymentStage(reason: unknown): reason is PaymentStage {
  return reason === "booking_paid" || reason === "dp_paid";
}

// Use the payment's own timestamp when present, and the source record's timestamp for legacy rows.
export function firstPayment<T extends { at: string; id: string }>(payments: T[]): T | undefined {
  return payments.sort((a, b) => (Date.parse(a.at) || Number.MAX_SAFE_INTEGER) - (Date.parse(b.at) || Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))[0];
}

// deno-lint-ignore no-explicit-any
type Db = any;

type BookingPaymentCandidate = {
  id: string;
  status: string;
  learner_id?: string;
  course_id?: string | null;
  created_at?: string;
  updated_at?: string;
};

// A hosted checkout can complete its ledger payment before the booking is confirmed.
export async function completedFunnelBookings<T extends BookingPaymentCandidate>(client: Db, bookings: T[]): Promise<Array<T & { paid_at?: string; payment_id?: string }>> {
  const learners = [...new Set(bookings.flatMap((booking) => booking.learner_id && booking.course_id ? [booking.learner_id] : []))];
  if (!learners.length) return bookings;
  const enrollment = await client.from("enrollment").select("learner_id, course_id, payment_id").in("learner_id", learners).eq("acquired_via_funnel", true);
  if (enrollment.error) throw enrollment.error;
  const rows = (enrollment.data ?? []) as Array<{ learner_id: string; course_id: string; payment_id?: string }>;
  const ids = [...new Set(rows.flatMap((row) => row.payment_id ? [row.payment_id] : []))];
  if (!ids.length) return bookings;
  const payment = await client.from("payment").select("id, created_at, updated_at").in("id", ids).eq("status", "completed");
  if (payment.error) throw payment.error;
  const byId = new Map<string, { created_at: string; updated_at?: string }>((payment.data ?? []).map((row: { id: string; created_at: string; updated_at?: string }) => [row.id, row]));
  return bookings.map((booking) => {
    const linked = rows.flatMap((row) => {
      const p = row.payment_id ? byId.get(row.payment_id) : undefined;
      return p && row.learner_id === booking.learner_id && row.course_id === booking.course_id &&
        (!booking.created_at || Date.parse(p.created_at) >= Date.parse(booking.created_at))
        ? [{ id: row.payment_id!, at: p.updated_at ?? p.created_at }] : [];
    });
    const first = firstPayment(linked);
    return first ? { ...booking, status: booking.status === "confirmed" ? "confirmed" : "payment_completed", paid_at: first.at, payment_id: first.id } : booking;
  });
}

export async function findFunnelPurchase(client: Db, phone: unknown): Promise<{ id: string; stage: PaymentStage } | undefined> {
  const phone10 = normalizePhone(phone);
  if (!phone10) return undefined;
  const [learners, shortages, holds] = await Promise.all([
    client.from("Learner").select("id").in("phone", phoneVariants(phone10)),
    client.from("funnel_instructor_shortages").select("id, created_at, paid_at").eq("phone_normalized", phone10).in("payment_status", PAID_DP_STATUSES),
    client.from("funnel_priority_holds").select("id, created_at, paid_at").eq("phone_normalized", phone10).in("status", PAID_PRIORITY_STATUSES),
  ]);
  if (learners.error || shortages.error || holds.error) throw learners.error || shortages.error || holds.error;
  const learnerIds = (learners.data ?? []).map((row: { id: string }) => row.id);
  const booking = learnerIds.length
    ? await client.from("booking").select("id, status, learner_id, course_id, created_at, updated_at").in("learner_id", learnerIds)
    : { data: [], error: null };
  if (booking.error) throw booking.error;
  const dp = (row: { id: string; paid_at?: string; created_at?: string }) => ({ id: row.id, at: row.paid_at ?? row.created_at ?? "", stage: "dp_paid" as const });
  const completed = await completedFunnelBookings<BookingPaymentCandidate>(client, booking.data ?? []);
  const courses = completed.filter((b) => PAID_BOOKING_STATUSES.includes(b.status))
    .map((row) => ({ id: row.id, at: row.paid_at ?? row.updated_at ?? row.created_at ?? "", stage: "booking_paid" as const }));
  return firstPayment<{ id: string; at: string; stage: PaymentStage }>([
    ...(shortages.data ?? []).map(dp), ...(holds.data ?? []).map(dp), ...courses,
  ]);
}

export async function assertLearnerHasNoFunnelPurchase(client: Db, learnerId: string): Promise<void> {
  const learner = await client.from("Learner").select("phone").eq("id", learnerId).maybeSingle();
  if (learner.error) throw learner.error;
  await assertNoFunnelPurchase(client, learner.data?.phone);
}

export async function assertNoFunnelPurchase(client: Db, phone: unknown): Promise<void> {
  const phone10 = normalizePhone(phone);
  if (!phone10) return;
  const { data: locked, error } = await client.from("funnel_lead_drafts").select("end_reason").eq("phone10", phone10).maybeSingle();
  if (error) throw error;
  if (isPaymentStage(locked?.end_reason) || await findFunnelPurchase(client, phone10)) {
    throw new BookingError(409, "purchase_complete", PURCHASE_COMPLETE_MESSAGE);
  }
}

export async function assertLeadHasNoFunnelPurchase(client: Db, leadId: string): Promise<void> {
  const lead = await client.from("funnel_leads").select("phone_normalized").eq("id", leadId).maybeSingle();
  if (lead.error) throw lead.error;
  await assertNoFunnelPurchase(client, lead.data?.phone_normalized);
}
