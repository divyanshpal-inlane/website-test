// booking-hold: the reservation window of a booking that is waiting for payment.
//   { bookingId, action: "extend" }  the customer starts to pay / the payment window is open: keep the lesson times
//                                    (200 { held, expiresAt } or 409 hold_expired: too late, nothing was taken, pick again)
//   { bookingId, action: "status" }  read-only: is the hold alive, until when? (the countdown on the payment step)
//   { bookingId, action: "change_payment_plan", installmentMode, client_session_id }
//                                    update the installment split without changing the lesson hold
// No payment is taken here.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { readBookingFlowConfig } from "../_shared/config.ts";
import { HOLD_EXPIRED_MESSAGE, bookingHoldStatus, extendBookingHold } from "../_shared/holdWindow.ts";
import { readHeldBookingPaymentPlan } from "../_shared/bookingPaymentPlan.ts";
import { releaseUnpaidOrderForPlanChange } from "../_shared/bookingPlanSwitch.ts";

import { assertLearnerHasNoFunnelPurchase } from "../_shared/funnelPurchase.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;
  try {
    const body = (await req.json().catch(() => ({}))) as {
      bookingId?: string; action?: string; installmentMode?: string; client_session_id?: string; includePaymentPlan?: boolean;
    };
    if (!body.bookingId || !UUID_RE.test(body.bookingId)) throw new BookingError(422, "validation_error", "A valid booking id is required.");
    const action = body.action ?? "extend";
    if (action !== "status" && action !== "extend" && action !== "change_payment_plan") {
      throw new BookingError(422, "validation_error", "Unknown booking hold action.");
    }
    const client = serviceClient();

    let outcome;
    if (action === "status" || action === "change_payment_plan") {
      const { data: setting, error } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
      if (error) throw error;
      const config = readBookingFlowConfig(setting?.value);
      if (action === "change_payment_plan") {
        const mode = body.installmentMode;
        if (!body.client_session_id || !UUID_RE.test(body.client_session_id) ||
          (mode !== "full" && mode !== "first_half") || !config.installment_modes.includes(mode)) {
          throw new BookingError(422, "validation_error", "Choose an available payment option.");
        }
        // The customer closed Razorpay without paying: replace the unpaid order so the other plan can be chosen.
        await releaseUnpaidOrderForPlanChange(client, body.bookingId, mode, {
          env: (n: string) => Deno.env.get(n) ?? "",
          fetchFn: fetch,
        });
        const { data, error } = await client.rpc("change_held_booking_payment_plan", {
          p_booking_id: body.bookingId,
          p_client_session_id: body.client_session_id,
          p_mode: mode,
          p_hold_minutes: config.hold_minutes || 15,
        });
        if (error) throw error;
        if (data?.error === "hold_expired") throw new BookingError(409, "hold_expired", HOLD_EXPIRED_MESSAGE);
        if (data?.error === "full_payment_only") throw new BookingError(422, "full_payment_only", "This course can only be paid in full.");
        if (!data?.installment) throw new BookingError(409, "payment_plan_unavailable", "We couldn't change the payment plan for this hold.");
        return jsonResponse(data);
      }
      outcome = await bookingHoldStatus(client, body.bookingId, config.hold_minutes || 15);
      if (outcome.ok && outcome.hold && body.includePaymentPlan === true && body.client_session_id && UUID_RE.test(body.client_session_id)) {
        const paymentPlan = await readHeldBookingPaymentPlan(client, body.bookingId, body.client_session_id);
        return jsonResponse({ held: true, expiresAt: outcome.expiresAt, extended: outcome.extended, paymentPlan });
      }
    } else {
      const booking = await client.from("booking").select("learner_id").eq("id", body.bookingId).maybeSingle();
      if (booking.error) throw booking.error;
      if (booking.data?.learner_id) await assertLearnerHasNoFunnelPurchase(client, booking.data.learner_id);
      outcome = await extendBookingHold(client, body.bookingId);
    }
    if (!outcome.ok) throw new BookingError(409, "hold_expired", HOLD_EXPIRED_MESSAGE);
    return jsonResponse(outcome.hold ? { held: true, expiresAt: outcome.expiresAt, extended: outcome.extended } : { held: false, reason: outcome.reason });
  } catch (e) {
    if (!(e instanceof BookingError)) console.error("booking-hold: failed", e instanceof Error ? e.message : e);
    return errorResponse(e);
  }
});
