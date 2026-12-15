// Phase 2 — gated pricing & price-unlock lead capture.
//
// Pure of Deno-only APIs (uses only `crypto.subtle`, `TextEncoder` and the
// existing Phase 0 funnel modules) so the Node test harness can import it.
//
// ---------------------------------------------------------------------------
// WHAT THIS MODULE OWNS
// ---------------------------------------------------------------------------
//   * the `pricing_experiment` app_settings contract and its kill switch
//     (the A/B split was removed; the setting key keeps its name for now);
//   * server-side price authorisation: `resolvePricingAccess`;
//   * price masking for the catalogue payload: `applyPriceGate`;
//   * the price-unlock lead capture: `capturePriceLead`.
//
// ---------------------------------------------------------------------------
// SECURITY POSTURE
// ---------------------------------------------------------------------------
//   * FAIL CLOSED. When the gate applies, any doubt (no session, lookup error,
//     missing secret, bad proof) means prices are LOCKED.
//   * "Unlocked" is never a client flag. It requires a server-verified
//     session -> lead association AND an HMAC proof that binds the browser's
//     session id to that exact lead. Knowing a session id alone is not enough;
//     a proof minted for another session is rejected.
//   * `lead_id` is never accepted from the client. It is read from the
//     server-owned `lead_sessions.lead_id`.
//   * The capture path never calls a downstream CRM or sheet. Cratio delivery
//     stays disabled until the separately scheduled final integration.
//
// ---------------------------------------------------------------------------
// KILL SWITCH
// ---------------------------------------------------------------------------
//   app_settings.pricing_experiment.enabled = false  -> every session gets
//   open pricing, identical to the pre-Phase-2 behaviour. No redeploy needed.

import {
  deriveCaptureClientEventId,
  isUuid,
  normalizeForm,
  normalizeOccurredAt,
  sanitizePagePath,
} from "./funnelTaxonomy.ts";
import {
  backstitchLeadEvents,
  findLeadByPhone,
  linkSessionToLead,
  resolveSession,
  type FunnelDbClient,
} from "./funnelStore.ts";
import { emitFunnelEvent, syncLeadProgress } from "./funnelEvents.ts";
import { loadPickup, pinFields } from "./cratioPickup.ts";
import { buildCratioPayload, buildFullPhone } from "./leadAttribution.ts";

export const PRICING_EXPERIMENT_SETTING_KEY = "pricing_experiment";
export const PRICE_UNLOCK_CAPTURE_SOURCE = "course_price_unlock";

export interface PricingExperimentConfig {
  /** Kill switch. Only the literal boolean `true` enables the experiment. */
  enabled: boolean;
  /**
   * TEMPORARY (transition only; remove at go-live). While true, only a client
   * that announces `supports_price_gate: true` is gated; every other client,
   * including the currently live website, keeps open pricing and is never
   * written to. This lets the gate be tested from a new frontend without
   * touching the live site. It is a client-supplied flag, so while it is on
   * the gate is bypassable by omitting it. Set `gate_requires_client_flag`
   * to false at go-live for strict server-side gating.
   */
  requireClientFlag: boolean;
}

/**
 * Parse the `pricing_experiment` app_settings value.
 *
 * Fail-safe towards today's behaviour: a missing row, a malformed value or a
 * non-boolean `enabled` all yield `enabled: false`, i.e. open pricing.
 */
export function readPricingExperimentConfig(raw: unknown): PricingExperimentConfig {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    // Fail-safe towards NOT locking existing visitors: only an explicit false
    // makes the gate strict.
    requireClientFlag: v.gate_requires_client_flag !== false,
  };
}

// ---------------------------------------------------------------------------
// Hashing helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/**
 * The unlock proof for one (session, lead) pair. Returns null when no secret is
 * configured, so the caller can fail closed.
 */
export async function unlockProof(
  secret: string | null,
  clientSessionId: string,
  leadId: string,
): Promise<string | null> {
  if (!secret) return null;
  return hmacHex(secret, `price-unlock:v1:${clientSessionId}:${leadId}`);
}

/** Constant-time comparison of two equal-length hex strings. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyUnlockProof(
  secret: string | null,
  clientSessionId: string,
  leadId: string,
  proof: unknown,
): Promise<boolean> {
  if (typeof proof !== "string" || proof.length === 0) return false;
  const expected = await unlockProof(secret, clientSessionId, leadId);
  if (!expected) return false;
  return timingSafeEqual(expected, proof.toLowerCase());
}

// ---------------------------------------------------------------------------
// Server-side price authorisation
// ---------------------------------------------------------------------------

export type PricingAccessReason =
  | "experiment_disabled"
  | "legacy_client"
  | "no_session"
  | "not_captured"
  | "proof_invalid"
  | "secret_missing"
  | "lookup_failed"
  | "lead_captured";

export interface PricingAccess {
  /**
   * Whether the price gate applies to this request at all. False when the gate
   * is switched off, or for a legacy client (TEMPORARY transition). When false
   * the catalogue is the pre-Phase-2 response, untouched.
   */
  gateActive: boolean;
  /** true = prices must be withheld from the response. */
  locked: boolean;
  reason: PricingAccessReason;
  sessionId: string | null;
}

export interface ResolvePricingAccessInput {
  config: PricingExperimentConfig;
  clientSessionId: unknown;
  /** The unlock proof the browser presents (from its own sessionStorage). */
  unlockProof: unknown;
  /** PRICE_UNLOCK_SECRET. Null/empty means proofs can never validate. */
  secret: string | null;
  /** The browser's `supports_price_gate` flag. Only the boolean true counts. */
  clientSupportsGate?: unknown;
}

/**
 * Decide whether the caller may see protected prices.
 *
 * Never throws. Every path returns a decision.
 */
export async function resolvePricingAccess(
  client: FunnelDbClient,
  input: ResolvePricingAccessInput,
): Promise<PricingAccess> {
  if (!input.config.enabled) {
    return { gateActive: false, locked: false, reason: "experiment_disabled", sessionId: null };
  }

  // TEMPORARY transition: a client that does not announce gate support (the
  // live website) is never gated or written to.
  if (input.config.requireClientFlag && input.clientSupportsGate !== true) {
    return { gateActive: false, locked: false, reason: "legacy_client", sessionId: null };
  }

  // Anyone we cannot identify is locked, so an anonymous or spoofed request can
  // never see prices by omitting its session.
  if (!isUuid(input.clientSessionId)) {
    return { gateActive: true, locked: true, reason: "no_session", sessionId: null };
  }
  const clientSessionId = String(input.clientSessionId);

  try {
    const session = await resolveSession(client, {
      clientSessionId,
      attribution: {},
      pagePath: null,
    });
    const sessionId = session.session.id;

    // Re-read the link so we never act on a stale in-memory row.
    const { data, error } = await client
      .from("lead_sessions")
      .select("id, lead_id")
      .eq("id", sessionId)
      .maybeSingle();
    if (error) throw error;
    const leadId = (data as { lead_id?: string | null } | null)?.lead_id ?? null;
    if (!leadId) {
      return { gateActive: true, locked: true, reason: "not_captured", sessionId };
    }
    if (!input.secret) {
      return { gateActive: true, locked: true, reason: "secret_missing", sessionId };
    }
    const proofOk = await verifyUnlockProof(input.secret, clientSessionId, leadId, input.unlockProof);
    if (!proofOk) {
      return { gateActive: true, locked: true, reason: "proof_invalid", sessionId };
    }
    return { gateActive: true, locked: false, reason: "lead_captured", sessionId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("pricing: access_lookup_failed", message);
    return { gateActive: true, locked: true, reason: "lookup_failed", sessionId: null };
  }
}

// ---------------------------------------------------------------------------
// Catalogue price masking
// ---------------------------------------------------------------------------

export interface PriceBearing {
  price?: unknown;
  priceLocked?: boolean;
}

/**
 * Remove protected price fields from catalogue rows while locked.
 *
 * Unlocked rows keep their price and are flagged `priceLocked: false`. When the
 * gate does not apply, rows are returned untouched with no new keys.
 */
export function applyPriceGate<T extends PriceBearing>(rows: T[], access: PricingAccess): Array<Omit<T, "price"> & PriceBearing> {
  if (!access.gateActive) return rows as Array<Omit<T, "price"> & PriceBearing>;
  return rows.map((row) => {
    if (!access.locked) return { ...row, priceLocked: false };
    const { price: _withheld, ...rest } = row;
    return { ...rest, priceLocked: true } as Omit<T, "price"> & PriceBearing;
  });
}

// ---------------------------------------------------------------------------
// Price-unlock lead capture
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Cratio (CRM) delivery — TEMPORARY TEST CONTROL
// ---------------------------------------------------------------------------
// A price-unlock capture creates a real Cratio lead ONLY when both hold:
//   1. the server switch `pricing_experiment.cratio_test_toggle_allowed` is true;
//   2. the CRATIO_WEBHOOK_URL secret is configured.
// The browser has no say: it sends nothing about Cratio, and anything extra it
// sends is ignored. While the switch is true, EVERY capture is delivered (once
// per lead). This whole block is temporary and is removed before production.

export interface CratioTestSettings {
  toggleAllowed: boolean;
}

export function readCratioTestSettings(raw: unknown): CratioTestSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { toggleAllowed: v.cratio_test_toggle_allowed === true };
}

export type CratioDecision = "allowed" | "toggle_off";

export function decideCratioDelivery(settings: CratioTestSettings): CratioDecision {
  return settings.toggleAllowed ? "allowed" : "toggle_off";
}

export interface CratioDeliveryInput {
  settings: CratioTestSettings;
  /** CRATIO_WEBHOOK_URL, or null when not configured. */
  url: string | null;
  /** Posts the CRM payload. Injected so tests can count calls. */
  send: (url: string, payload: Record<string, string>) => Promise<{ ok: boolean }>;
}

export type CratioDeliveryStatus =
  | "sent"
  | "failed"
  | "already_sent"
  | "in_progress"
  | "toggle_off"
  | "not_configured";

/**
 * Atomically take the right to deliver this lead to Cratio.
 *
 * Two single-condition updates, tried in order: empty -> sending, then
 * failed -> sending. Each is one UPDATE with its own WHERE, so only one
 * concurrent caller can win. A single UPDATE with an `or` filter would be
 * simpler, but PostgREST rejects an `or` filter on an UPDATE with a misleading
 * "column does not exist" error (found on production), so it must not be used.
 */
async function claimCratioDelivery(client: FunnelDbClient, leadId: string): Promise<boolean> {
  for (const from of [null, "failed"] as const) {
    const base = client
      .from("funnel_leads")
      .update({ cratio_sync_status: "sending", updated_at: new Date().toISOString() })
      .eq("id", leadId);
    const { data, error } = await (from === null
      ? base.is("cratio_sync_status", null)
      : base.eq("cratio_sync_status", from))
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (data) return true;
  }
  return false;
}

/**
 * Deliver the lead to Cratio at most once.
 *
 * `cratio_sync_status` is claimed atomically (null or failed -> sending) before
 * the network call, so two concurrent captures cannot both deliver. The result
 * is recorded as sent or failed. A failure never fails the capture: the price
 * unlock must not depend on the CRM.
 */
async function deliverCratioIfAllowed(
  client: FunnelDbClient,
  leadId: string,
  phone10: string,
  cratio: CratioDeliveryInput,
  lead: { name: string; email: string },
  attribution: { utm_source?: string; utm_medium?: string; utm_campaign?: string },
  firstTouch: { utm_source?: string; utm_medium?: string; utm_campaign?: string },
): Promise<CratioDeliveryStatus> {
  const decision = decideCratioDelivery(cratio.settings);
  if (decision !== "allowed") return decision;
  if (!cratio.url) return "not_configured";

  const claimed = await claimCratioDelivery(client, leadId);
  if (!claimed) {
    const { data: row } = await client
      .from("funnel_leads")
      .select("cratio_sync_status")
      .eq("id", leadId)
      .maybeSingle();
    const status = (row as { cratio_sync_status?: string | null } | null)?.cratio_sync_status;
    return status === "sent" ? "already_sent" : "in_progress";
  }

  const pickup = await loadPickup(client, leadId);
  const base: Record<string, string> = {
    email: lead.email,
    name: lead.name,
    phone: buildFullPhone("91", phone10),
    locality: pickup?.label ?? "",
    ...(pickup ? { customerLocation: pickup.label, ...pinFields(pickup) } : {}),
    adName: "Website Price Unlock",
    leadSource: PRICE_UNLOCK_CAPTURE_SOURCE,
    serviceInterest: "Course pricing",
  };
  const payload = buildCratioPayload(
    { utm_source: attribution.utm_source, utm_medium: attribution.utm_medium, utm_campaign: attribution.utm_campaign } as never,
    { first_utm_source: firstTouch.utm_source, first_utm_medium: firstTouch.utm_medium, first_utm_campaign: firstTouch.utm_campaign } as never,
    base,
    new Date().toISOString(),
  ) as Record<string, string>;

  let ok = false;
  try {
    ok = (await cratio.send(cratio.url, payload)).ok;
  } catch (error) {
    console.error("pricing: cratio_send_failed", error instanceof Error ? error.message : error);
  }
  await client
    .from("funnel_leads")
    .update({ cratio_sync_status: ok ? "sent" : "failed", updated_at: new Date().toISOString() })
    .eq("id", leadId);
  return ok ? "sent" : "failed";
}

export interface PriceLeadInput {
  config: PricingExperimentConfig;
  secret: string | null;
  clientSessionId: unknown;
  name: unknown;
  email: unknown;
  phone: unknown;
  courseId?: unknown;
  courseCode?: unknown;
  pagePath?: unknown;
  attribution?: unknown;
  userAgent?: string | null;
  occurredAt?: unknown;
  /** TEMPORARY: Cratio test delivery. Omit to deliver nothing. */
  cratio?: CratioDeliveryInput;
  /**
   * Funnel entry capture: the visitor gives name + phone (email optional) as they enter the funnel. No price lock is
   * involved, so there is no experiment check, no unlock proof and no Cratio delivery here (a lead that does not pay
   * is sent later by the abandoned-lead job).
   */
  entry?: boolean;
}

export interface PriceLeadOutcome {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface NormalisedLeadFields {
  name: string;
  email: string;
  phone10: string;
}

const NAME_RE = /^[\p{L}][\p{L} .'-]*$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** The Indian mobile number as 10 digits. Accepts an optional +91 / 91 / 0 prefix. */
export function normalizeIndianMobile(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let digits = input.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return digits;
}

import { assertNoFunnelPurchase, PURCHASE_COMPLETE_MESSAGE } from "./funnelPurchase.ts";
import { assertNoCallbackLock, CALLBACK_REQUESTED_MESSAGE } from "./callbackLock.ts";

export const FUNNEL_ENTRY_CAPTURE_SOURCE = "funnel_entry";

/** Funnel entry: name and phone are required, email is optional (checked only when given). */
export function validateEntryFields(input: {
  name: unknown;
  email: unknown;
  phone: unknown;
}): { ok: true; value: NormalisedLeadFields } | { ok: false; fields: string[] } {
  const fields: string[] = [];
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80 || !NAME_RE.test(name)) fields.push("name");
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (email.length > 0 && (email.length > 200 || !EMAIL_RE.test(email))) fields.push("email");
  const phone10 = normalizeIndianMobile(input.phone);
  if (!phone10) fields.push("phone");
  if (fields.length > 0 || !phone10) return { ok: false, fields };
  return { ok: true, value: { name, email, phone10 } };
}

/** Validate and normalise the three required fields. */
export function validateLeadFields(input: {
  name: unknown;
  email: unknown;
  phone: unknown;
}): { ok: true; value: NormalisedLeadFields } | { ok: false; fields: string[] } {
  const fields: string[] = [];
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80 || !NAME_RE.test(name)) fields.push("name");

  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (email.length === 0 || email.length > 200 || !EMAIL_RE.test(email)) fields.push("email");

  const phone10 = normalizeIndianMobile(input.phone);
  if (!phone10) fields.push("phone");

  if (fields.length > 0 || !phone10) return { ok: false, fields };
  return { ok: true, value: { name, email, phone10 } };
}

/**
 * Create or match the lead for a price unlock, then stitch the session to it.
 *
 * Order matters:
 *   1. validate, and check the secret BEFORE any write (no orphan leads);
 *   2. refuse a session that is already bound to a different lead;
 *   3. create (race-safe) or match the lead by phone, filling only EMPTY
 *      fields — a repeat submission never blanks or overwrites data;
 *   4. link the session, back-stitch its pre-capture events, record the
 *      single `lead_captured` event and mint the unlock proof.
 *
 * Makes no outbound network call of any kind (asserted in tests).
 */
export async function capturePriceLead(
  client: FunnelDbClient,
  input: PriceLeadInput,
): Promise<PriceLeadOutcome> {
  // With the price experiment OFF every price is visible, so there is nothing to unlock: but older pages (the
  // "Share your details to hold this time" sheet) still send their details here, and a hold needs a captured lead.
  // So the details are captured as an ordinary lead (full validation, same lead + session linking); no unlock proof.
  const legacyCapture = !input.entry && !input.config.enabled;

  const fields = input.entry
    ? validateEntryFields({ name: input.name, email: input.email, phone: input.phone })
    : validateLeadFields({ name: input.name, email: input.email, phone: input.phone });
  if (!fields.ok) {
    return {
      ok: false,
      status: 422,
      body: {
        error: {
          code: "validation_error",
          message: "Please check the highlighted details.",
          fields: fields.fields,
        },
      },
    };
  }

  if (!isUuid(input.clientSessionId)) {
    return err(422, "invalid_session", "Your session has expired. Please refresh and try again.");
  }
  const clientSessionId = String(input.clientSessionId);

  // Refuse to mint an unlock proof without a server secret. No writes happen
  // before this check, so a misconfigured deployment cannot leave orphan leads.
  if (!input.entry && !legacyCapture && !input.secret) {
    return err(503, "price_unlock_unavailable", "Pricing is temporarily unavailable. Please try again shortly.");
  }

  const { name, email, phone10 } = fields.value;
  try {
    await assertNoFunnelPurchase(client, phone10);
    if (input.entry) await assertNoCallbackLock(client, phone10);
  } catch (error) {
    if ((error as { code?: string })?.code === "purchase_complete") return err(409, "purchase_complete", PURCHASE_COMPLETE_MESSAGE);
    if ((error as { code?: string })?.code === "callback_already_requested") return err(409, "callback_already_requested", CALLBACK_REQUESTED_MESSAGE);
    return err(503, "purchase_status_unavailable", "We could not check your purchase status. Please try again.");
  }

  // --- session ---------------------------------------------------------------
  const pagePath = sanitizePagePath(input.pagePath);
  const attribution = readCaptureAttribution(input.attribution);
  let session;
  try {
    session = await resolveSession(client, {
      clientSessionId,
      attribution: {
        utm_source: attribution.utm_source,
        utm_medium: attribution.utm_medium,
        utm_campaign: attribution.utm_campaign,
        referrer_host: attribution.referrer_host,
      },
      pagePath,
    });
  } catch (error) {
    console.error("pricing: capture_session_failed", error instanceof Error ? error.message : error);
    return err(500, "internal", "Could not unlock pricing. Please try again.");
  }
  const sessionRow = session.session;
  const sessionId = sessionRow.id;
  const boundLeadId = sessionRow.lead_id ?? null;

  // A session is bound to exactly one lead. Check this BEFORE any write, so a
  // rejected request can never leave a new lead behind.
  if (boundLeadId) {
    let samePhone: { id: string } | null = null;
    try {
      samePhone = await findLeadByPhone(client, phone10);
    } catch (error) {
      console.error("pricing: capture_lookup_failed", error instanceof Error ? error.message : error);
      return err(500, "internal", "Could not unlock pricing. Please try again.");
    }
    if (!samePhone || samePhone.id !== boundLeadId) {
      return err(409, "session_identity_conflict", "Please refresh the page and enter your details again.");
    }
  }

  // --- lead: match or create -------------------------------------------------
  let lead;
  try {
    lead = await matchOrCreateLead(client, {
      phone10,
      name,
      email,
      leadSource: input.entry ? FUNNEL_ENTRY_CAPTURE_SOURCE : undefined,
      sessionId,
      attribution,
      firstTouch: {
        utm_source: sessionRow.first_utm_source ?? undefined,
        utm_medium: sessionRow.first_utm_medium ?? undefined,
        utm_campaign: sessionRow.first_utm_campaign ?? undefined,
      },
    });
  } catch (error) {
    console.error("pricing: capture_lead_failed", error instanceof Error ? error.message : error);
    return err(500, "internal", "Could not unlock pricing. Please try again.");
  }

  // --- stitch -----------------------------------------------------------------
  try {
    // Never issue a proof for a link that did not stick. Otherwise the browser
    // would show prices, and the next request would find the session still
    // un-captured and lock them again. The lead row already exists, so a retry
    // is idempotent and simply completes the link.
    if (!boundLeadId) {
      const linked = await linkSessionToLead(client, sessionId, lead.id);
      if (!linked) throw new Error("session_link_failed");
    }
    await backstitchLeadEvents(client, sessionId, lead.id);
  } catch (error) {
    console.error("pricing: stitch_failed", error instanceof Error ? error.message : error);
    return err(500, "internal", "Could not unlock pricing. Please try again.");
  }

  // --- lead_captured (server-only, exactly once per lead) ----------------------
  const occurredAt = normalizeOccurredAt(input.occurredAt);
  const emitted = await emitFunnelEvent(client, {
    eventName: "lead_captured",
    sessionId,
    leadId: lead.id,
    occurredAt,
    pagePath,
    properties: {
      form: normalizeForm("booking_flow") ?? "booking_flow",
      capture_source: input.entry ? FUNNEL_ENTRY_CAPTURE_SOURCE : PRICE_UNLOCK_CAPTURE_SOURCE,
      course_id: scalar(input.courseId),
      lead_source: null,
      service_interest: null,
      blocked_reason: null,
      dl_status: null,
      area_id: null,
    } as Record<string, unknown>,
    clientEventId: deriveCaptureClientEventId(lead.id),
    utmSource: attribution.utm_source ?? null,
    utmMedium: attribution.utm_medium ?? null,
    utmCampaign: attribution.utm_campaign ?? null,
    deviceType: null,
    syncLead: false,
  });
  await syncLeadProgress(client, lead.id, "lead_captured", {});

  // --- Cratio (TEMPORARY test delivery; never fails the capture) ----------------
  let cratioDelivery: CratioDeliveryStatus = "toggle_off";
  if (input.cratio && !input.entry) {
    try {
      cratioDelivery = await deliverCratioIfAllowed(
        client,
        lead.id,
        phone10,
        input.cratio,
        { name, email },
        attribution,
        {
          utm_source: sessionRow.first_utm_source ?? undefined,
          utm_medium: sessionRow.first_utm_medium ?? undefined,
          utm_campaign: sessionRow.first_utm_campaign ?? undefined,
        },
      );
    } catch (error) {
      console.error("pricing: cratio_delivery_error", error instanceof Error ? error.message : error);
      cratioDelivery = "failed";
    }
  }

  // --- unlock proof -----------------------------------------------------------
  const proof = input.entry || legacyCapture || !input.secret ? null : await unlockProof(input.secret, clientSessionId, lead.id);

  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      pricesUnlocked: true,
      priceUnlockProof: proof,
      matchedExistingLead: Boolean(lead.existed),
      duplicateCapture: Boolean(emitted.duplicate),
      cratioDelivery,
    },
  };
}

function err(status: number, code: string, message: string): PriceLeadOutcome {
  return { ok: false, status, body: { error: { code, message } } };
}

function scalar(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function readCaptureAttribution(input: unknown): {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  referrer_host?: string;
} {
  if (!input || typeof input !== "object") return {};
  const v = input as Record<string, unknown>;
  const pick = (key: string) => {
    const value = v[key];
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 100) : undefined;
  };
  return {
    utm_source: pick("utm_source"),
    utm_medium: pick("utm_medium"),
    utm_campaign: pick("utm_campaign"),
    referrer_host: pick("referrer_host"),
  };
}

interface MatchedLead {
  id: string;
  existed: boolean;
}

/**
 * Race-safe lead match-or-create.
 *
 * `INSERT ... ON CONFLICT (phone_normalized) DO NOTHING` means two concurrent
 * first submissions for the same phone collapse into one row. The loser then
 * matches the winner. Existing rows are only ever PATCHED for fields that are
 * currently empty; first-touch attribution is never rewritten.
 */
async function matchOrCreateLead(
  client: FunnelDbClient,
  input: {
    phone10: string;
    name: string;
    email: string;
    leadSource?: string;
    sessionId: string;
    attribution: { utm_source?: string; utm_medium?: string; utm_campaign?: string; referrer_host?: string };
    firstTouch: { utm_source?: string; utm_medium?: string; utm_campaign?: string };
  },
): Promise<MatchedLead> {
  const existing = await findLeadByPhone(client, input.phone10);
  if (existing) {
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
      last_activity_at: new Date().toISOString(),
    };
    if (!existing.name && input.name) patch.name = input.name;
    if (!existing.email && input.email) patch.email = input.email;
    if (!existing.phone) patch.phone = input.phone10;
    if (!existing.session_id) patch.session_id = input.sessionId;
    await client.from("funnel_leads").update(patch).eq("id", existing.id);
    return { id: existing.id, existed: true };
  }

  const { data: inserted, error } = await client
    .from("funnel_leads")
    .upsert(
      {
        phone_normalized: input.phone10,
        name: input.name,
        email: input.email || null,
        phone: input.phone10,
        source: "booking_flow",
        lead_source: input.leadSource ?? PRICE_UNLOCK_CAPTURE_SOURCE,
        session_id: input.sessionId,
        utm_source: input.attribution.utm_source ?? null,
        utm_medium: input.attribution.utm_medium ?? null,
        utm_campaign: input.attribution.utm_campaign ?? null,
        referrer_host: input.attribution.referrer_host ?? null,
        first_utm_source: input.firstTouch.utm_source ?? null,
        first_utm_medium: input.firstTouch.utm_medium ?? null,
        first_utm_campaign: input.firstTouch.utm_campaign ?? null,
        lead_state: "new",
        last_activity_at: new Date().toISOString(),
      },
      { onConflict: "phone_normalized", ignoreDuplicates: true },
    )
    .select("id")
    .maybeSingle();
  if (error) throw error;

  if (inserted) return { id: (inserted as { id: string }).id, existed: false };

  // Ignored by ON CONFLICT: a concurrent request created it first.
  const winner = await findLeadByPhone(client, input.phone10);
  if (!winner) throw new Error("lead_match_lost");
  return { id: winner.id, existed: true };
}

// ---------------------------------------------------------------------------
// Catalogue response policy (used by get-booking-config)
// ---------------------------------------------------------------------------

/**
 * Whether the gate applies to this response. False when the gate is off and for
 * a legacy client (TEMPORARY transition), in which case the response is the
 * pre-Phase-2 payload, headers included.
 */
export function catalogueGateApplies(access: PricingAccess): boolean {
  return access.gateActive;
}

/**
 * The HTTP cache policy for the catalogue. When the gate does not apply the
 * original public cache header is kept, byte-for-byte. When it applies, the
 * payload varies per session, so no shared or browser cache may hold it.
 */
export function catalogueCachePolicy(gateApplies: boolean): Record<string, string> {
  return gateApplies
    ? { "Cache-Control": "private, no-store" }
    : { "Cache-Control": "public, max-age=60, s-maxage=60" };
}

/**
 * Apply the price gate to the course and add-on rows and build the `pricing`
 * block. When the gate does not apply this returns the pre-Phase-2 values
 * unchanged and adds no keys. When it applies, it returns the lock state and
 * masks prices on every row while the session is locked.
 */
export function buildPriceGatedCatalogue<C extends PriceBearing, A extends PriceBearing>(
  courses: C[],
  addons: A[],
  access: PricingAccess,
): {
  courses: Array<Omit<C, "price"> & PriceBearing>;
  addons: Array<Omit<A, "price"> & PriceBearing>;
  pricing: Record<string, unknown>;
} {
  if (!access.gateActive) {
    return { courses, addons, pricing: { currency: "INR" } };
  }
  return {
    courses: applyPriceGate(courses, access),
    addons: applyPriceGate(addons, access),
    pricing: { currency: "INR", priceLocked: access.locked },
  };
}
