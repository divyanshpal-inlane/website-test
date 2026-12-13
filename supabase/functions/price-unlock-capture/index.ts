// Phase 2 — price-unlock lead capture (gated pricing).
//
// Called from the booking catalogue when a visitor submits the "Unlock course
// pricing" sheet. Validates name / mobile / email, matches or creates the lead
// (never duplicating it), stitches the session to the lead, records the single
// `lead_captured` event, and returns the unlock proof that lets the browser ask
// for protected prices.
//
// DELIBERATELY NOT the popup's `capture-lead`. That function delivers to Cratio
// and the Google Sheet. This one delivers NOTHING. Cratio creation remains
// disabled until the separately scheduled final integration.
//
// Request body:
//   {
//     "name": "...", "email": "...", "phone": "9876543210",
//     "client_session_id": "<uuid v4>",
//     "course_id": "<uuid>", "course_code": "...",   // optional, for analytics
//     "page_path": "/book",
//     "attribution": { "utm_source": "...", ... }     // optional
//   }
//
// Response (200): { ok, pricesUnlocked, priceUnlockProof, experimentVariant,
//                   matchedExistingLead, duplicateCapture }
// Errors: 404 experiment_disabled · 422 validation_error (with `fields`) /
//         invalid_session · 409 session_identity_conflict · 429 rate_limited ·
//         503 price_unlock_unavailable · 500 internal

import { cratioHeaders } from "../_shared/cratioWebhook.ts";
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
  PRICING_EXPERIMENT_SETTING_KEY,
  capturePriceLead,
  normalizeIndianMobile,
  readCratioTestSettings,
  readPricingExperimentConfig,
} from "../_shared/priceGate.ts";

/** POST a JSON payload to the Cratio webhook. Times out after 8 seconds. */
async function postToCratio(url: string, payload: Record<string, string>): Promise<{ ok: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: cratioHeaders(url, (n) => Deno.env.get(n)),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { ok: response.status >= 200 && response.status < 300 };
  } catch (error) {
    console.error("price-unlock-capture: cratio_post_failed", (error as Error)?.message ?? error);
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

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
    console.error("price-unlock-capture: service_client_failed", (error as Error)?.message ?? error);
    return jsonResponse({ error: { code: "internal", message: "Could not unlock pricing." } }, 500);
  }

  // --- rate limits (own buckets: never shares counters with the popup) -------
  const phone10 = normalizeIndianMobile(body.phone);
  if (phone10) {
    const memoryPhone = hitRateLimit(
      `pricecap:${phone10}`,
      CAPTURE_RATE_LIMIT_MAX,
      CAPTURE_RATE_LIMIT_WINDOW_MS,
    );
    if (!memoryPhone.allowed) return TOO_MANY();
    const durablePhone = await consumeRateLimit(client, {
      bucketKey: await phoneBucketKey(`pricecap:${phone10}`),
      limit: CAPTURE_RATE_LIMIT_MAX,
      windowMs: CAPTURE_RATE_LIMIT_WINDOW_MS,
    });
    if (!durablePhone.allowed) return TOO_MANY();
  }

  const clientIp = extractClientIp(req);
  if (clientIp) {
    const memoryIp = hitRateLimit(
      `pricecapip:${clientIp}`,
      CAPTURE_IP_RATE_LIMIT_MAX,
      CAPTURE_IP_RATE_LIMIT_WINDOW_MS,
    );
    if (!memoryIp.allowed) return TOO_MANY();
    const durableIp = await consumeRateLimit(client, {
      bucketKey: await ipBucketKey(`pricecap:${clientIp}`),
      limit: CAPTURE_IP_RATE_LIMIT_MAX,
      windowMs: CAPTURE_IP_RATE_LIMIT_WINDOW_MS,
    });
    if (!durableIp.allowed) return TOO_MANY();
  }

  // --- experiment config --------------------------------------------------------
  const { data: experimentRow } = await client
    .from("app_settings")
    .select("value")
    .eq("key", PRICING_EXPERIMENT_SETTING_KEY)
    .maybeSingle();
  const config = readPricingExperimentConfig(experimentRow?.value);

  const outcome = await capturePriceLead(client as never, {
    config,
    secret: Deno.env.get("PRICE_UNLOCK_SECRET") ?? null,
    clientSessionId: body.client_session_id,
    name: body.name,
    email: body.email,
    phone: body.phone,
    courseId: body.course_id,
    courseCode: body.course_code,
    pagePath: body.page_path,
    attribution: body.attribution,
    userAgent: req.headers.get("user-agent"),
    occurredAt: body.occurred_at,
    // TEMPORARY Cratio test delivery, decided only by the server switch in
    // priceGate.ts (decideCratioDelivery). Nothing in the request body can
    // influence it.
    cratio: (Deno.env.get("CRATIO_REST_BASE_URL") && Deno.env.get("CRATIO_REST_API_KEY")) ? undefined : {
      settings: readCratioTestSettings(experimentRow?.value),
      url: Deno.env.get("CRATIO_WEBHOOK_URL") ?? null,
      send: postToCratio,
    },
  });

  return jsonResponse(outcome.body, outcome.status);
});
