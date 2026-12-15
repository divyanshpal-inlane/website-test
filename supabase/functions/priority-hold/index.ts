// The DP (down payment) flow of the booking site: preferences -> verified configured payment -> CRM lead.
// All logic lives in ../_shared/dpHandler.ts so it is unit-tested; this file only adapts it to HTTP.
// OFF until app_settings.priority_hold.enabled = true. See the handler for the safety rules.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError, isBookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { handleDp, type DpBody } from "../_shared/dpHandler.ts";

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  try {
    let body: DpBody;
    try {
      body = (await req.json()) as DpBody;
    } catch {
      throw new BookingError(422, "validation_error", "Invalid JSON body.");
    }
    const result = await handleDp(body, {
      client: serviceClient(),
      fetchFn: fetch,
      env: (name) => Deno.env.get(name) ?? "",
      userAgent: req.headers.get("user-agent"),
      origin: req.headers.get("origin"),
    });
    return jsonResponse(result);
  } catch (error) {
    if (isBookingError(error)) return errorResponse(error);
    console.error("priority-hold unexpected error:", error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong. Please try again." } }, 500);
  }
});
