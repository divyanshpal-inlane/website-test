// booking-hold: the reservation window of a booking that is waiting for payment.
//   { bookingId, action: "extend" }  the customer starts to pay / the payment window is open: keep the lesson times
//                                    (200 { held, expiresAt } or 409 hold_expired: too late, nothing was taken, pick again)
//   { bookingId, action: "status" }  read-only: is the hold alive, until when? (the countdown on the payment step)
// Money is never touched here.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { readBookingFlowConfig } from "../_shared/config.ts";
import { HOLD_EXPIRED_MESSAGE, bookingHoldStatus, extendBookingHold } from "../_shared/holdWindow.ts";

import { assertLearnerHasNoFunnelPurchase } from "../_shared/funnelPurchase.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;
  try {
    const body = (await req.json().catch(() => ({}))) as { bookingId?: string; action?: string };
    if (!body.bookingId || !UUID_RE.test(body.bookingId)) throw new BookingError(422, "validation_error", "A valid booking id is required.");
    const action = body.action === "status" ? "status" : "extend";
    const client = serviceClient();

    let outcome;
    if (action === "status") {
      const { data: setting } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
      outcome = await bookingHoldStatus(client, body.bookingId, readBookingFlowConfig(setting?.value).hold_minutes || 15);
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
