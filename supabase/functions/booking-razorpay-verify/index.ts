import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { bookingCheckoutMode, readBookingFlowConfig } from "../_shared/config.ts";
import { verifyBookingGatewayPayment } from "../_shared/bookingGateway.ts";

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
        "Razorpay verification is disabled for website bookings.",
      );
    }

    const body = (await req.json()) as {
      bookingId?: string;
      paymentId?: unknown;
      razorpay_order_id?: unknown;
      razorpay_payment_id?: unknown;
      razorpay_signature?: unknown;
      client_session_id?: unknown;
      skipThankYou?: unknown;
    };

    return jsonResponse(
      await verifyBookingGatewayPayment(client, body, {
        env: (n) => Deno.env.get(n) ?? "",
        fetchFn: fetch,
        clientSessionId: typeof body.client_session_id === "string" ? body.client_session_id : null,
        userAgent: req.headers.get("user-agent"),
        skipThankYou: body.skipThankYou === true && mode !== "live",
      }),
    );
  } catch (error) {
    return errorResponse(error);
  }
});
