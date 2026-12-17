import { BookingError } from "./errors.ts";

export const CALLBACK_REQUESTED_MESSAGE = "You’ve already requested a callback. Our team will contact you shortly. Please wait for our call before booking.";

type Db = any;

// These rows are only written after the customer confirms.
export const CALLBACK_REASONS = ["2w_other_state", "no_4w_no_2w", "own_ll", "no_preferred_slot"] as const;

/**
 * EVERY confirmed callback ("Talk to an expert", "Times don't work? We'll call you", the licence callbacks) ends the journey:
 * the customer lands on the thank-you page and booking and payment stay closed for the phone until Sales has called.
 */
export const LOCKING_CALLBACK_REASONS = CALLBACK_REASONS;

export function isConfirmedCallbackReason(reason: unknown): boolean {
  return (CALLBACK_REASONS as readonly string[]).includes(String(reason));
}

export function isLockingCallbackReason(reason: unknown): boolean {
  return (LOCKING_CALLBACK_REASONS as readonly string[]).includes(String(reason));
}

export async function hasCallbackLock(client: Db, leadId: string): Promise<boolean> {
  const { data, error } = await client.from("funnel_callback_requests").select("reason, answers")
    .eq("lead_id", leadId);
  if (error) throw error;
  return (data ?? []).some((row: { reason?: string; answers?: { booking_locked?: boolean } }) =>
    isConfirmedCallbackReason(row.reason) || row.answers?.booking_locked === true);
}

export async function assertNoCallbackLock(client: Db, phone: unknown): Promise<void> {
  const phone10 = String(phone ?? "").replace(/\D/g, "").slice(-10);
  if (phone10.length !== 10) return;
  const { data, error } = await client.from("funnel_leads").select("id").eq("phone_normalized", phone10).limit(1).maybeSingle();
  if (error) throw error;
  if (data?.id && await hasCallbackLock(client, data.id)) {
    throw new BookingError(409, "callback_already_requested", CALLBACK_REQUESTED_MESSAGE);
  }
}

export async function assertLearnerHasNoCallbackLock(client: Db, learnerId: string): Promise<void> {
  const { data, error } = await client.from("Learner").select("phone").eq("id", learnerId).maybeSingle();
  if (error) throw error;
  await assertNoCallbackLock(client, data?.phone);
}
