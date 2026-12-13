import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { serviceClient } from "../_shared/client.ts";
import { jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { handleBookingWebhook } from "../_shared/bookingWebhook.ts";

serve(async (req) => {
  try {
    if (req.method !== "POST") throw new BookingError(405, "method_not_allowed", "POST required.");
    return jsonResponse(await handleBookingWebhook(await req.text(), req.headers.get("x-razorpay-signature"), serviceClient(), {
      env: (name) => Deno.env.get(name) ?? "", fetchFn: fetch,
    }));
  } catch (error) { return errorResponse(error); }
});
