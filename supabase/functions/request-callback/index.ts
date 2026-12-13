// "Our Sales team will call you back": stores the request of a visitor whose answers end there (no booking is made) and
// calls the Cratio anchor (a labelled placeholder: nothing is sent to Cratio yet). See _shared/salesCallback.ts.
//
// Body: { client_session_id, reason: "2w_other_state", answers: { licence4W: "none", has2W: true, sameState: false } }
// Response (200): { ok, requested, alreadyRequested }
// Body { action: "set_time", client_session_id, reason, preferredTime: morning|afternoon|evening|anytime } -> { ok, preferredTime } (404 callback_not_found when there is no such request)
// Errors: 422 validation_error / lead_required (sign-up first) · 500

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { sendReadyDrafts } from "../_shared/cratioSender.ts";
import { resolveSessionLead } from "../_shared/slotHolds.ts";
import { handleCallbackRequest, handleCallbackTime } from "../_shared/salesCallback.ts";

serve(async (req: Request) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;
  if (req.method !== "POST") {
    return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST." } }, 405);
  }
  try {
    const raw = await req.text();
    const parsed = raw && raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: { code: "validation_error", message: "Malformed JSON body." } }, 422);
    }
    const body = parsed as Record<string, unknown>;
    // action "set_time": the visitor picked when they would like the call (see handleCallbackTime)
    if (body.action === "set_time") return jsonResponse(await handleCallbackTime(body, { client: serviceClient() }));
    const client = serviceClient();
    const result = await handleCallbackRequest(body, { client });
    if (body.reason === "no_preferred_slot") {
      try {
        const id = await resolveSessionLead(client, body.client_session_id);
        const { data } = await client.from("funnel_leads").select("phone_normalized").eq("id", id).maybeSingle();
        if (/^\d{10}$/.test(data?.phone_normalized ?? "")) {
          await sendReadyDrafts({ client, callbackPhone: data.phone_normalized, env: (key) => Deno.env.get(key), fetchFn: fetch });
        }
      } catch (e) {
        console.error("request-callback: CRM delivery failed", e instanceof Error ? e.message : String(e));
      }
    }
    return jsonResponse(result);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return jsonResponse({ error: { code: "validation_error", message: "Malformed JSON body." } }, 422);
    }
    return errorResponse(error);
  }
});
