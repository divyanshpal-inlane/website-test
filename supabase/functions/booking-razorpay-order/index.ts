import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { assertPendingBookingLessonsAvailable } from "../_shared/instructorUnavailabilityGuard.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { bookingCheckoutMode, readBookingFlowConfig } from "../_shared/config.ts";
import { createBookingGatewayOrder } from "../_shared/bookingGateway.ts";

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  try {
    if (req.method !== "POST") {
      throw new BookingError(405, "method_not_allowed", "POST required.");
    }
    const client = serviceClient();
    const { data: settingRow } = await client
      .from("app_settings")
      .select("value")
      .eq("key", "booking_flow")
      .maybeSingle();
    const config = readBookingFlowConfig(settingRow?.value);

    if (!config.enabled) {
      throw new BookingError(422, "booking_disabled", "Online booking is not available right now.");
    }
    const mode = bookingCheckoutMode(config, settingRow?.value);
    if (mode === "test") {
      throw new BookingError(
        409,
        "gateway_not_enabled",
        "Razorpay checkout is disabled for website bookings.",
      );
    }

    const body = (await req.json()) as {
      bookingId?: string;
      learnerId?: unknown;
      installmentMode?: unknown;
      client_session_id?: unknown;
      skipThankYou?: unknown;
    };

    return jsonResponse(
      await createBookingGatewayOrder(client, body, mode, {
        env: (n) => Deno.env.get(n) ?? "",
        fetchFn: fetch,
        assertPayableSchedule: (bookingId) => assertPendingBookingLessonsAvailable(client, bookingId),
        clientSessionId: typeof body.client_session_id === "string" ? body.client_session_id : null,
        userAgent: req.headers.get("user-agent"),
        skipThankYou: body.skipThankYou === true && config.payment_mode !== "live",
      }),
    );
  } catch (error) {
    return errorResponse(error);
  }
});
