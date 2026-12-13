import { BookingError } from "./errors.ts";

export const CALLBACK_REQUESTED_MESSAGE = "You’ve already requested a callback. Our team will contact you shortly. Please wait for our call before booking.";

type Db = any;

export async function hasCallbackLock(client: Db, leadId: string): Promise<boolean> {
  const { data, error } = await client.from("funnel_callback_requests").select("answers")
    .eq("lead_id", leadId).eq("reason", "no_preferred_slot");
  if (error) throw error;
  return (data ?? []).some((row: { answers?: { booking_locked?: boolean } }) => row.answers?.booking_locked === true);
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
