import { assertVerifiedFunnelContact, contactOtpEnabled } from "../_shared/funnelContactOtp.ts";
import { hasCallbackLock, CALLBACK_REQUESTED_MESSAGE } from "../_shared/callbackLock.ts";
import { resolveSessionLead } from "../_shared/slotHolds.ts";
import { errorResponse } from "../_shared/errors.ts";

// Funnel entry capture: the visitor gives their name and phone as they enter the booking funnel.
//
// Creates or matches the lead (never duplicating it), stitches the session to it and records `lead_captured`.
// Delivers NOTHING downstream: a lead that does not pay is sent to the CRM later by `funnel-abandoned-leads`,
// and a paid down payment by `priority-hold`.
//
// Body: { name, phone, email?, client_session_id, page_path?, attribution? }
// Response (200): { ok, matchedExistingLead, duplicateCapture }
// Errors: 422 validation_error (with `fields`) / invalid_session · 409 session_identity_conflict · 429 rate_limited · 500

import { savePickup } from "../_shared/cratioPickup.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { serviceClient } from "../_shared/client.ts";
import { extractClientIp, ipBucketKey, phoneBucketKey } from "../_shared/funnelEvents.ts";
import { consumeRateLimit, hitRateLimit } from "../_shared/funnelStore.ts";
import {
  CAPTURE_IP_RATE_LIMIT_MAX,
  CAPTURE_IP_RATE_LIMIT_WINDOW_MS,
  CAPTURE_RATE_LIMIT_MAX,
  CAPTURE_RATE_LIMIT_WINDOW_MS,
} from "../_shared/funnelTaxonomy.ts";
import {
  capturePriceLead,
  normalizeIndianMobile,
  readPricingExperimentConfig,
} from "../_shared/priceGate.ts";

const TOO_MANY = () =>
  jsonResponse(
    { error: { code: "rate_limited", message: "Too many attempts. Try again shortly." } },
    429,
  );

serve(async (req: Request) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST." } }, 405);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    const parsed = raw && raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: { code: "validation_error", message: "Malformed JSON body." } }, 422);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: { code: "validation_error", message: "Malformed JSON body." } }, 422);
  }

  let client;
  try {
    client = serviceClient();
  } catch (error) {
    console.error("funnel-entry-capture: service_client_failed", (error as Error)?.message ?? error);
    return jsonResponse({ error: { code: "internal", message: "Could not unlock pricing." } }, 500);
  }

  if (body.action === "purchase_status") {
    try {
      const leadId = await resolveSessionLead(client, body.client_session_id);
      return jsonResponse(await hasCallbackLock(client, leadId)
        ? { locked: true, kind: "callback", message: CALLBACK_REQUESTED_MESSAGE }
        : { locked: false });
    } catch (error) {
      return errorResponse(error);
    }
  }

  // --- rate limits (own buckets: never shares counters with the popup) -------
  const phone10 = normalizeIndianMobile(body.phone);
  if (phone10) {
    const memoryPhone = hitRateLimit(
      `entry:${phone10}`,
      CAPTURE_RATE_LIMIT_MAX,
      CAPTURE_RATE_LIMIT_WINDOW_MS,
    );
    if (!memoryPhone.allowed) return TOO_MANY();
    const durablePhone = await consumeRateLimit(client, {
      bucketKey: await phoneBucketKey(`entry:${phone10}`),
      limit: CAPTURE_RATE_LIMIT_MAX,
      windowMs: CAPTURE_RATE_LIMIT_WINDOW_MS,
    });
    if (!durablePhone.allowed) return TOO_MANY();
  }

  const clientIp = extractClientIp(req);
  if (clientIp) {
    const memoryIp = hitRateLimit(
      `entryip:${clientIp}`,
      CAPTURE_IP_RATE_LIMIT_MAX,
      CAPTURE_IP_RATE_LIMIT_WINDOW_MS,
    );
    if (!memoryIp.allowed) return TOO_MANY();
    const durableIp = await consumeRateLimit(client, {
      bucketKey: await ipBucketKey(`entry:${clientIp}`),
      limit: CAPTURE_IP_RATE_LIMIT_MAX,
      windowMs: CAPTURE_IP_RATE_LIMIT_WINDOW_MS,
    });
    if (!durableIp.allowed) return TOO_MANY();
  }

  let verifyPhone = false;
  try {
    const { data: setting, error } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
    if (error) throw error;
    verifyPhone = contactOtpEnabled(setting?.value, req.headers.get("origin"), Deno.env.get("FUNNEL_CONTACT_OTP_PILOT_ORIGINS"));
    if (verifyPhone) {
      await assertVerifiedFunnelContact(client, key => Deno.env.get(key), body.client_session_id, "phone", body.phone);
    }
  } catch (error) {
    return errorResponse(error);
  }

  const outcome = await capturePriceLead(client as never, {
    entry: true,
    config: readPricingExperimentConfig(null),
    secret: null,
    clientSessionId: body.client_session_id,
    name: body.name,
    email: verifyPhone ? undefined : body.email,
    phone: body.phone,
    courseId: body.course_id,
    courseCode: body.course_code,
    pagePath: body.page_path,
    attribution: body.attribution,
    userAgent: req.headers.get("user-agent"),
    occurredAt: body.occurred_at,
  });

  if (outcome.ok) {
    await savePickup(client, body.client_session_id, body.location_label,
      { latitude: body.latitude, longitude: body.longitude }, body.selected_at_ms);
  }
  // The proof fields only matter to the price lock, which no longer exists for this flow.
  const { priceUnlockProof: _proof, pricesUnlocked: _unlocked, cratioDelivery: _cratio, ...safe } = outcome.body as Record<string, unknown>;
  return jsonResponse(outcome.ok ? safe : outcome.body, outcome.status);
});
