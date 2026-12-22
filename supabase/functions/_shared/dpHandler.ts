import { depositPoint, loadPickup } from "./cratioPickup.ts";
import { assertGatewayKey, verifyCapturedPayment } from "./razorpayValidation.ts";
// The logic behind the `priority-hold` edge function (the DP flow). Dependencies (database client, fetch, environment,
// user agent) are injected so the same code runs under the Node test harness.
//
// A shortage record (funnel_instructor_shortages) is created by the function that DETECTS the shortage
// (check-location-serviceability for NO_ACTIVE_INSTRUCTOR, get-booking-slots for COURSE_ASSIGNMENT_FAILED). This
// handler then takes the customer from that record to a verified down payment and a CRM lead:
//
//   config            -> is the flow on, the DP amount (server setting, never from the browser), payment mode
//   get               -> the caller's shortage record (used by the preference page, also after a reload)
//   save_preferences  -> the customer's availability / preferences (needs a captured lead)
//   create_order      -> the DP order (re-used on retry; the server fixes the amount)
//   report_payment    -> the customer cancelled or the gateway reported a failure (audit + safe retry)
//   confirm           -> verify the payment server-side, mark it paid ONCE, create the CRM lead ONCE
//   decline           -> the customer chose not to pay
//
// Safety rules (each is tested):
//   * OFF unless app_settings.priority_hold.enabled. The CRM lead is a second switch (cratio_enabled).
//   * The amount is set here from app_settings; a browser amount is never read.
//   * A record becomes "paid" only through a verified payment, by one atomic conditional update: a duplicate confirm,
//     a retry or two racing callbacks produce exactly one paid state, one payment event and one CRM lead.
//   * Live mode checks the Razorpay signature, re-reads the order AND the payment from Razorpay (order id, amount,
//     currency, status). Test approval exists only while booking_flow.payment_mode = "test".
//   * Cancelled / failed payments are recorded and retried on the SAME order; nothing is charged twice.
//   * A CRM problem never loses a payment: the money is recorded first, the lead status is kept separately and the
//     lead is retried (never duplicated) on the next confirm.
//   * The captured receipt's database trigger provisions the ordinary course enrollment and scheduling request.
//     It never assigns an instructor or confirms a class; Ops uses the existing scheduling flow.

import { BookingError } from "./errors.ts";
import { isLicenceType, outcomeReasonFromShortage, readLicenceFlowSettings, salesNoteFor } from "./licenceFlow.ts";
import { readCratioMapping } from "./cratioMapping.ts";
import { runAfterTokenPaid } from "./licenceActions.ts";
import { loadDepositSchedules } from "./leadDraftStore.ts";
import { depositSchedule } from "./leadDraft.ts";
import { draftOwnsLeadFor } from "./leadOwnership.ts";
import { cratioHeaders } from "./cratioWebhook.ts";
import { readBookingFlowConfig } from "./config.ts";
import { checkoutPrefill } from "./checkoutPrefill.ts";
import { deriveHashedClientEventId, emitServerEvent } from "./funnelEvents.ts";
import { hasFunnelRestCredentials } from "./cratioFunnelRest.ts";
import { assertNoCallbackLock } from "./callbackLock.ts";
import { assertNoFunnelPurchase, findFunnelPurchase } from "./funnelPurchase.ts";
import { isUuid, resolveSessionLead } from "./slotHolds.ts";
import { istTodayISO } from "./validation.ts";
import { loadRtoCatalogue } from "./rtoCatalogue.ts";
import { originInPilot } from "./funnelContactOtp.ts";
import { WEBSITE_PRICING_PILOT_ENV, loadWebsiteCataloguePricing, websiteCoursePrice, type WebsiteCataloguePricing } from "./websiteCataloguePricing.ts";
import { resolveRto, validateSelection } from "./rtoEngine.ts";
import { computeBookingAmounts } from "./pricing.ts";
import {
  buildAdditionalNote,
  buildCratioLead,
  buildFollowUpNote,
  cleanText,
  dpBreakdown,
  dpPopupMessage,
  extractCratioLeadId,
  normalizeDpPreferences,
  readDpSettings,
  summariseWindows,
  type DpPreferences,
  type ShortageReason,
} from "./dpFlow.ts";

export interface DpBody {
  action?: string;
  client_session_id?: string | null;
  shortage_id?: string | null;
  course_id?: string | null;
  preferences?: unknown;
  licence?: { hasFourWheelerDl?: unknown; twoWheelerLicenseState?: unknown; serviceCode?: unknown } | null;
  /** "LL for 4W" / "Yes, I have DL for 4W". */
  licence_type?: unknown;
  /** CLASSES_ONLY (a 4W licence holder) | CLASSES_AND_RTO ("RTO + Class": no class scheduling is asked). */
  service?: unknown;
  locality?: unknown;
  outcome?: unknown;
  error?: { code?: unknown; description?: unknown; reason?: unknown; payment_id?: unknown } | null;
  razorpay_order_id?: unknown;
  razorpay_payment_id?: unknown;
  razorpay_signature?: unknown;
}

// deno-lint-ignore no-explicit-any
type Db = any;

export interface DpDeps {
  client: Db;
  fetchFn: typeof fetch;
  env: (name: string) => string;
  userAgent: string | null;
  origin?: string | null;
  now?: () => Date;
}

interface Shortage {
  service?: string | null;
  licence_type?: string | null;
  id: string;
  client_session_id: string;
  lead_id: string | null;
  contact_name: string | null;
  contact_email: string | null;
  phone_normalized: string | null;
  shortage_reason: ShortageReason;
  algorithm_flag: string | null;
  location_label: string | null;
  latitude: number | null;
  longitude: number | null;
  course_id: string | null;
  course_name: string | null;
  course_price: number | null;
  quoted_total?: number | null;
  course_lessons: number | null;
  availability_requirements: { startDate?: string | null; preferredTimes?: string[] } | null;
  service?: string | null;
  licence: { hasFourWheelerDl?: boolean | null; twoWheelerLicenseState?: string | null; serviceCode?: string | null } | null;
  preferences: DpPreferences | null;
  dp_amount: number;
  payment_status: string;
  payment_id: string | null;
  payment_order_id: string | null;
  cratio_status: string;
  cratio_attempts: number;
  status: string;
}

interface Payment {
  id: string;
  shortage_id: string;
  client_session_id?: string;
  mode: string;
  order_id: string | null;
  payment_id: string | null;
  amount: number;
  status: string;
  attempts: number;
  attempt_expires_at?: string | null;
  created_at: string;
}

const DP_ORDER_LEASE_MS = 30_000;
const dpRecoveryError = () =>
  new BookingError(
    409,
    "payment_recovery_required",
    "Your down payment is being checked. Please retry shortly; do not pay again.",
  );

async function dpGatewayRequest(deps: DpDeps, keyId: string, keySecret: string, path: string, init: RequestInit = {}) {
  try {
    const res = await deps.fetchFn(`https://api.razorpay.com/v1/${path}`, {
      ...init,
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: razorpayAuth(keyId, keySecret), "Content-Type": "application/json" },
    });
    if (!res.ok) {
      console.error("dp: gateway_http_error", path, res.status);
      throw new Error(`gateway ${res.status}`);
    }
    return await res.json();
  } catch {
    throw new BookingError(502, "payment_unavailable", "We couldn't confirm the payment gateway right now. Please try again.");
  }
}

async function loadSettings(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "priority_hold").maybeSingle();
  return readDpSettings(data?.value);
}

async function loadFlow(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
  const flow = readBookingFlowConfig(data?.value);
  // The deposit Razorpay switch only promotes the mode; every deposit row stays in the shared ledger the
  // Operations Webapp reads, so a paid test deposit is visible in Payment Tracker / Learner management.
  const depositTest = flow.payment_mode === "test" && data?.value?.deposit_gateway_test === true;
  return { ...flow, payment_mode: depositTest ? "gateway_test" as const : flow.payment_mode };
}

async function loadShortage(client: Db, id: unknown, sessionId: string): Promise<Shortage> {
  if (!isUuid(id)) throw new BookingError(422, "validation_error", "We couldn't find your request. Please start again.");
  const { data, error } = await client
    .from("funnel_instructor_shortages")
    .select("*")
    .eq("id", id)
    .eq("client_session_id", sessionId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new BookingError(404, "not_found", "We couldn't find your request. Please start again.");
  return data as Shortage;
}

async function ledger(client: Db, shortageId: string): Promise<Payment[]> {
  const { data, error } = await client.from("funnel_dp_payments").select("*").eq("shortage_id", shortageId);
  if (error) throw error;
  return ((data ?? []) as Payment[]).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}

async function logPaymentEvent(client: Db, shortageId: string, paymentRowId: string | null, eventType: string, detail: Record<string, unknown>) {
  try {
    await client.from("funnel_dp_payment_events").insert({ shortage_id: shortageId, payment_id: paymentRowId, event_type: eventType, detail });
  } catch (e) {
    console.error("dp: payment_event_failed", eventType, e instanceof Error ? e.message : e);
  }
}

async function emit(
  deps: DpDeps,
  s: { client_session_id: string; lead_id: string | null },
  eventName: "priority_hold_initiated" | "priority_hold_paid" | "priority_hold_declined",
  properties: Record<string, unknown>,
  keyParts: string[],
) {
  try {
    await emitServerEvent(deps.client, {
      eventName,
      clientSessionId: s.client_session_id,
      leadId: s.lead_id,
      occurredAt: new Date().toISOString(),
      properties,
      clientEventId: await deriveHashedClientEventId(eventName, ...keyParts),
      userAgent: deps.userAgent,
    });
  } catch (e) {
    console.error("dp: event_failed", eventName, e instanceof Error ? e.message : e);
  }
}

export async function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string, secret: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === signature;
}

/** "29 Nov 2026 14:41 IST". */
export function formatIst(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][ist.getUTCMonth()];
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${ist.getUTCDate()} ${mon} ${ist.getUTCFullYear()} ${hh}:${mm} IST`;
}

function sanitizeLicence(input: DpBody["licence"]) {
  const four = typeof input?.hasFourWheelerDl === "boolean" ? input.hasFourWheelerDl : null;
  const two = ["none", "ll_only", "active_dl"].includes(String(input?.twoWheelerLicenseState)) ? String(input?.twoWheelerLicenseState) : null;
  return { hasFourWheelerDl: four, twoWheelerLicenseState: two };
}

const razorpayAuth = (id: string, secret: string) => `Basic ${btoa(`${id}:${secret}`)}`;

// ───────────────────────── CRM lead ─────────────────────────

function licenceFirstReservation(service: unknown, licenceType: unknown, hasFourWheelerDl: unknown) {
  return service === "CLASSES_AND_RTO" && !isLicenceType(licenceType) && hasFourWheelerDl !== true;
}

function reservationQuoteRequired() {
  return new BookingError(409, "reservation_quote_required", "Please return to your course, select your licence option and review the total before paying.");
}

const reservationChanged = () =>
  new BookingError(409, "reservation_changed", "This reservation changed. Review the updated details before paying.");

function reservationDeposit(
  settings: ReturnType<typeof readDpSettings>,
  service: unknown,
  licenceType: unknown,
  hasFourWheelerDl: unknown,
) {
  if (!licenceFirstReservation(service, licenceType, hasFourWheelerDl)) return settings.amount;
  if (settings.noLicenceAmount == null) {
    throw new BookingError(503, "deposit_not_configured", "The deposit for classes with licence assistance is unavailable right now.");
  }
  return settings.noLicenceAmount;
}

const CRATIO_RETRYABLE = ["not_attempted", "failed"];

/** Creates the CRM lead once. Returns the status written to the record. Never throws. */
async function sendCratioLead(deps: DpDeps, s: Shortage, pay: { paymentId: string; orderId: string; status: string; paidAtIso: string }, settings: ReturnType<typeof readDpSettings>): Promise<string> {
  const client = deps.client;
  try {
    // The first confirmed purchase owns the lead. Keep one sender for each phone.
    const purchase = await findFunnelPurchase(client, s.phone_normalized);
    const superseded = purchase && (purchase.stage !== "dp_paid" || purchase.id !== s.id);
    const noLicenceReservation = s.service === "CLASSES_AND_RTO" && !isLicenceType(s.licence_type) && s.licence?.hasFourWheelerDl !== true;
    if (hasFunnelRestCredentials(deps.env) || superseded || !settings.cratioEnabled) {
      await client.from("funnel_instructor_shortages").update({ cratio_status: "disabled", updated_at: new Date().toISOString() }).eq("id", s.id).in("cratio_status", CRATIO_RETRYABLE);
      return "disabled";
    }
    // ONE lead system: a 4W DL / LL holder in the draft sender's scope gets the draft's lead (end reason dp_paid), not this one.
    const dpLicence = isLicenceType(s.licence_type) ? (String(s.licence_type).toLowerCase() as "dl" | "ll") : s.licence?.hasFourWheelerDl === true ? "dl" : noLicenceReservation ? "none" : null;
    if (dpLicence && s.phone_normalized && (await draftOwnsLeadFor(client, dpLicence, s.phone_normalized))) {
      await client.from("funnel_instructor_shortages").update({ cratio_status: "disabled", updated_at: new Date().toISOString() }).eq("id", s.id).in("cratio_status", CRATIO_RETRYABLE);
      return "disabled";
    }
    // Cratio leads are created through the webhook only (its keys are mapped inside the CRM).
    const url = deps.env("CRATIO_WEBHOOK_URL") || deps.env("CRATIO_DP_WEBHOOK_URL") || deps.env("VITE_CRATIO_WEBHOOK_URL");
    if (!url) {
      await client.from("funnel_instructor_shortages").update({ cratio_status: "not_configured", updated_at: new Date().toISOString() }).eq("id", s.id).in("cratio_status", CRATIO_RETRYABLE);
      return "not_configured";
    }

    // Claim: only one request may send. A duplicate or a retry finds it claimed (or already sent) and does nothing.
    const { data: claimed, error: claimError } = await client
      .from("funnel_instructor_shortages")
      .update({ cratio_status: "pending", cratio_attempts: (s.cratio_attempts ?? 0) + 1, updated_at: new Date().toISOString() })
      .eq("id", s.id)
      .in("cratio_status", [...CRATIO_RETRYABLE, "disabled", "not_configured"])
      .select("id");
    if (claimError) throw claimError;
    if (!claimed || claimed.length === 0) return "already_handled";

    const { data: fresh } = await client.from("funnel_instructor_shortages").select("*").eq("id", s.id).maybeSingle();
    const row = (fresh ?? s) as Shortage;
    const prefs = row.preferences as DpPreferences;
    const { data: lead } = row.lead_id
      ? await client.from("funnel_leads").select("name, email, phone_normalized, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid").eq("id", row.lead_id).maybeSingle()
      : { data: null };
    const l = (lead ?? {}) as Record<string, string | null>;

    const point = depositPoint(row, row.lead_id ? await loadPickup(client, row.lead_id) : null);
    const note = {
      amountRupees: Number(row.dp_amount),
      reason: row.shortage_reason,
      preferences: prefs,
      paymentId: pay.paymentId,
      paidAtIst: formatIst(new Date(pay.paidAtIso)),
      course: row.course_name ? { name: row.course_name, price: row.course_price == null ? null : Number(row.course_price), totalLessons: row.course_lessons } : null,
      location: { label: row.location_label, latitude: point.latitude, longitude: point.longitude },
      originalRequest: row.availability_requirements,
      algorithmFlag: row.algorithm_flag,
    };
    const followUpNote = buildFollowUpNote(note);
    const additionalNote = buildAdditionalNote(note);
    const four = row.licence?.hasFourWheelerDl ?? null;
    const twoState = row.licence?.twoWheelerLicenseState ?? null;
    const payload = buildCratioLead(
      {
        name: row.contact_name ?? l.name ?? "",
        email: row.contact_email ?? l.email ?? "",
        phone10: row.phone_normalized ?? l.phone_normalized ?? "",
        amountRupees: Number(row.dp_amount),
        reason: row.shortage_reason,
        preferences: prefs,
        followUpNote,
        additionalNote,
        locationLabel: row.location_label ?? "",
        latitude: point.latitude,
        longitude: point.longitude,
        course: row.course_name ? { name: row.course_name, price: row.course_price == null ? null : Number(row.course_price), totalLessons: row.course_lessons } : null,
        fourWheelerDl: four,
        quotedTotal: row.quoted_total == null ? null : Number(row.quoted_total),
        licenceFirst: noLicenceReservation,
        licenceServiceCode: row.licence?.serviceCode,
        twoWheelerDl: twoState === null ? null : twoState === "active_dl",
        payment: { paymentId: pay.paymentId, orderId: pay.orderId, status: pay.status, gateway: "razorpay", paidAtIso: pay.paidAtIso },
        attribution: { utmSource: l.utm_source, utmMedium: l.utm_medium, utmCampaign: l.utm_campaign, utmContent: l.utm_content, gclid: l.gclid },
        leadDateIso: pay.paidAtIso,
      },
      settings.cratioKeys,
    );

    // A retry can occur after Ops has already assigned this deposit's instructor.
    // A missing enrollment must never prevent delivery of the payment lead.
    try {
      const { dpEnrollment, dpLessons } = await loadDepositSchedules(client, [row.id]);
      const teacher = depositSchedule(dpEnrollment.get(row.id), dpLessons)?.instructor;
      if (teacher) payload.instructorName = teacher;
    } catch {
      console.warn("DP instructor lookup unavailable");
    }

    // Spec: the token lead is also in the "add services" filter and carries the sales-call note.
    {
      const { data: lf } = await client.from("app_settings").select("value").eq("key", "licence_flow").maybeSingle();
      const mapping = readCratioMapping(lf?.value?.cratio);
      (payload as Record<string, string>)[mapping.addServices.key] = mapping.addServices.value;
      const noteKey = settings.cratioKeys.nextFollowUpNotes;
      if (noteKey && isLicenceType(row.licence_type)) {
        const p = payload as Record<string, string>;
        p[noteKey] = [p[noteKey], salesNoteFor(row.licence_type, readLicenceFlowSettings(lf?.value))].filter(Boolean).join(" | ");
      }
    }
    let ok = false;
    let status = 0;
    let bodyText = "";
    let leadId: string | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await deps.fetchFn(url, { method: "POST", headers: cratioHeaders(url, deps.env), body: JSON.stringify(payload), signal: controller.signal });
      clearTimeout(timer);
      status = res.status;
      ok = res.status >= 200 && res.status < 300;
      try {
        bodyText = (await res.text()).slice(0, 2000);
      } catch {
        bodyText = "";
      }
      if (ok && bodyText) {
        try {
          leadId = extractCratioLeadId(JSON.parse(bodyText));
        } catch {
          leadId = null;
        }
      }
    } catch (e) {
      console.error("dp: cratio_post_failed", e instanceof Error ? e.message : e);
    }
    const result = ok ? "sent" : "failed";
    await client
      .from("funnel_instructor_shortages")
      .update({
        cratio_status: result,
        cratio_lead_id: leadId,
        cratio_response: { httpStatus: status, body: bodyText },
        cratio_sent_at: ok ? new Date().toISOString() : null,
        follow_up_note: followUpNote,
        additional_note: additionalNote,
        updated_at: new Date().toISOString(),
      })
      .eq("id", s.id);
    return result;
  } catch (e) {
    console.error("dp: cratio_failed", e instanceof Error ? e.message : e);
    return "failed";
  }
}

async function completeDpPayment(
  deps: DpDeps,
  s: Shortage,
  row: Payment,
  args: { orderId: string; paymentId: string; method: string | null; rawPayment: Record<string, unknown> | null; mode: string },
  settings: ReturnType<typeof readDpSettings>,
): Promise<{ paid: true; alreadyPaid?: boolean }> {
  const client = deps.client;
  const now = (deps.now ?? (() => new Date()))();
  const paidAtIso = now.toISOString();

  const { data: rpcOut, error: rpcError } = await client.rpc("complete_dp_gateway_payment", {
    p_shortage_id: s.id,
    p_dp_payment_id: row.id,
    p_order_id: args.orderId,
    p_gateway_payment_id: args.paymentId,
    p_method: args.method,
    p_raw_payment: args.rawPayment,
    p_paid_at: paidAtIso,
    p_mode: args.mode,
  });
  if (rpcError) throw rpcError;

  const alreadyPaid = rpcOut?.alreadyPaid === true;
  if (!alreadyPaid) {
    await emit(deps, s, "priority_hold_paid", { course_id: s.course_id, amount: Number(row.amount) }, [s.id, args.paymentId]);
  }

  const cratio = await sendCratioLead(deps, s, { paymentId: args.paymentId, orderId: args.orderId, status: "captured", paidAtIso }, settings);
  await runAfterTokenPaid({ client, env: deps.env, fetchFn: deps.fetchFn as typeof fetch }, s.id);
  console.log("dp: paid", { id: s.id, cratio, alreadyPaid });
  return alreadyPaid ? { paid: true, alreadyPaid: true } : { paid: true };
}

/** Used by the Razorpay webhook when a payment.captured / order.paid event matches funnel_dp_payments. */
import { funnelRazorpayEnv } from "./funnelRazorpayEnv.ts";

export async function completeDpWebhookPayment(
  db: Db,
  dpRow: Payment,
  gatewayPaymentId: string,
  deps: { env: (name: string) => string; fetchFn: typeof fetch; userAgent?: string | null; now?: () => Date },
) {
  const fullDeps: DpDeps = { client: db, fetchFn: deps.fetchFn, env: deps.env, userAgent: deps.userAgent ?? null, now: deps.now };
  const settings = await loadSettings(db);
  const { data: s, error } = await db.from("funnel_instructor_shortages").select("*").eq("id", dpRow.shortage_id).maybeSingle();
  if (error) throw error;
  if (!s) throw new BookingError(404, "not_found", "Shortage record not found.");
  if (!["live", "gateway_test"].includes(dpRow.mode) || !dpRow.order_id) {
    throw new BookingError(409, "payment_verification_failed", "DP order is not in a gateway mode.");
  }
  const env = funnelRazorpayEnv(deps.env, dpRow.mode);
  const keyId = env("RAZORPAY_KEY_ID");
  const secret = env("RAZORPAY_KEY_SECRET");
  if (!secret || !keyId) throw new BookingError(503, "payment_not_configured", "Payment credentials are not configured.");
  assertGatewayKey(dpRow.mode, keyId);
  const pay = await verifyCapturedPayment({
    orderId: dpRow.order_id,
    paymentId: gatewayPaymentId,
    amount: Number(dpRow.amount),
    keyId,
    secret,
    fetchFn: deps.fetchFn,
  });
  return await completeDpPayment(
    fullDeps,
    s as Shortage,
    dpRow,
    {
      orderId: dpRow.order_id,
      paymentId: gatewayPaymentId,
      method: typeof pay.method === "string" ? pay.method : null,
      rawPayment: pay,
      mode: dpRow.mode,
    },
    settings,
  );
}

// ───────────────────────── the handler ─────────────────────────

export async function handleDp(body: DpBody, deps: DpDeps): Promise<Record<string, unknown>> {
  const client = deps.client;
  const flow = await loadFlow(client);
  const configured = await loadSettings(client);
  const pilot = (deps.env("FUNNEL_LICENCE_DEPOSIT_PILOT_ORIGINS") ?? "").trim();
  const useLicenceRate = !pilot || (flow.payment_mode === "gateway_test" && originInPilot(deps.origin, pilot));
  const settings = useLicenceRate ? configured : { ...configured, noLicenceAmount: configured.amount };

  if (body.action === "config") {
    return { enabled: settings.enabled, amount: settings.amount, noLicenceAmount: settings.noLicenceAmount, paymentMode: flow.payment_mode };
  }
  if (!settings.enabled) throw new BookingError(403, "feature_disabled", "This option isn't available right now.");

  const sessionId = body.client_session_id;
  if (!isUuid(sessionId)) {
    throw new BookingError(422, "validation_error", "We couldn't identify your session. Please refresh the page and try again.");
  }
  const now = (deps.now ?? (() => new Date()))();

  const s = await loadShortage(client, body.shortage_id, sessionId);

  // ───────────── get ─────────────
  if (body.action === "get") {
    const settled = s.payment_status === "paid" || s.payment_status === "refunded";
    const deposit = settled ? Number(s.dp_amount)
      : reservationDeposit(settings, s.service, s.licence_type, s.licence?.hasFourWheelerDl);
    const total = s.quoted_total ?? (settled || !licenceFirstReservation(s.service, s.licence_type, s.licence?.hasFourWheelerDl) ? s.course_price : null);
    return {
      shortageId: s.id,
      reason: s.shortage_reason,
      status: s.status,
      paymentStatus: s.payment_status,
      amount: deposit,
      message: dpPopupMessage(s.shortage_reason, deposit),
      preferencesSaved: s.preferences !== null,
      preferencesSummary: s.preferences ? summariseWindows(s.preferences) : null,
      licenceServiceCode: s.licence?.serviceCode ?? null,
      course: s.course_id ? { id: s.course_id, name: s.course_name, price: s.course_price == null ? null : Number(s.course_price), lessons: s.course_lessons } : null,
      // The numbers on the payment page come from here, never from the browser.
      breakdown: dpBreakdown(deposit, s.course_id && total != null ? Number(total) : null),
    };
  }

  // ───────────── save_preferences ─────────────
  if (body.action === "save_preferences") {
    const leadId = await resolveSessionLead(client, sessionId); // 422 lead_required when not captured
    if (s.status !== "open" || s.payment_status === "paid") {
      throw new BookingError(409, "not_open", "This request is already complete.");
    }
    const prefs = normalizeDpPreferences(body.preferences, istTodayISO());
    if (!prefs.ok) throw new BookingError(422, "validation_error", prefs.message);

    const { data: lead, error: leadError } = await client.from("funnel_leads").select("name, email, phone_normalized, locality").eq("id", leadId).maybeSingle();
    if (leadError) throw leadError;
    if (!lead?.phone_normalized) throw new BookingError(422, "lead_required", "Please share your details first.");

    const licenceType = isLicenceType(body.licence_type) ? body.licence_type : null;
    const facts = sanitizeLicence(body.licence);
    const code = body.licence?.serviceCode;
    const licence = {
      ...facts,
      ...(body.service === "CLASSES_AND_RTO" && !licenceType && facts.hasFourWheelerDl !== true &&
        (code === "rto_4w_ll_dl" || code === "rto_4w_ll") ? { serviceCode: code } : {}),
    };
    const patch: Record<string, unknown> = {
      lead_id: leadId,
      contact_name: lead.name ?? null,
      contact_email: lead.email ?? null,
      phone_normalized: lead.phone_normalized,
      preferences: prefs.value,
      preferences_submitted_at: now.toISOString(),
      licence,
      ...(licenceType || body.service === "CLASSES_AND_RTO" ? { licence_type: licenceType } : {}),
      ...(body.service === "CLASSES_ONLY" || body.service === "CLASSES_AND_RTO" ? { service: body.service } : {}),
      outcome_reason: outcomeReasonFromShortage(String(s.shortage_reason)),
      updated_at: now.toISOString(),
    };
    const place = cleanText(body.locality, 500);
    if (place && !s.location_label) patch.location_label = place;
    else if (!s.location_label && lead.locality) patch.location_label = lead.locality;

    // Snapshot server catalogue pricing; the browser only selects a course ID.
    let websitePricing: WebsiteCataloguePricing | undefined;
    if (!s.course_id && isUuid(body.course_id)) {
      const { data: course } = await client.from("Courses").select("id, name, price, total_lessons, duration").eq("id", body.course_id).or("enabled.is.null,enabled.eq.true").maybeSingle();
      if (course) {
        patch.course_id = course.id;
        patch.course_name = course.name ?? null;
        websitePricing = await loadWebsiteCataloguePricing(client, { origin: deps.origin, pilotOrigins: deps.env(WEBSITE_PRICING_PILOT_ENV) });
        const price = websiteCoursePrice(websitePricing, course);
        patch.course_price = price > 0 ? price : null;
        patch.course_lessons = Number(course.total_lessons) || Number(course.duration) || null;
      }
    }
    // Snapshot the same chargeable catalogue lines as checkout. The deposit
    // itself does not change and the base class price remains separate.
    const previousCode = s.licence?.serviceCode;
    const changingQuote = s.quoted_total != null && licence.serviceCode !== previousCode;
    if (changingQuote && !licence.serviceCode) throw reservationQuoteRequired();
    if (changingQuote && (s.payment_status !== "not_started" || s.payment_order_id != null)) {
      throw new BookingError(409, "quote_changed", "Checkout has already started for the saved licence option. Choose it again to continue, or contact us to change it.");
    }
    if (licence.serviceCode && (s.quoted_total == null || changingQuote)) {
      const courseId = s.course_id ?? patch.course_id;
      const basePrice = Number(s.course_price ?? patch.course_price);
      if (typeof courseId !== "string" || !Number.isFinite(basePrice) || basePrice <= 0) {
        throw new BookingError(422, "course_required", "Select a course before reserving classes and licence services.");
      }
      websitePricing ??= await loadWebsiteCataloguePricing(client, { origin: deps.origin, pilotOrigins: deps.env(WEBSITE_PRICING_PILOT_ENV) });
      const { rows, rules } = await loadRtoCatalogue(client, websitePricing);
      const plan = resolveRto({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "none", state: null } } }, [licence.serviceCode], rows, rules);
      const valid = validateSelection(plan);
      if (!valid.ok || !plan.lines.some((line) => line.code === licence.serviceCode && !line.includedIn)) {
        throw new BookingError(422, "licence_price_unavailable", "That licence option is no longer available. Please choose it again.");
      }
      const lines = plan.lines.filter((line) => !line.includedIn);
      const { data: included, error: includedError } = await client.from("course_addons")
        .select("addon_id").eq("course_id", courseId).eq("included", true).in("addon_id", lines.map((line) => line.addonId));
      if (includedError) throw includedError;
      const includedIds = new Set((included ?? []).map((item: { addon_id: string }) => item.addon_id));
      patch.quoted_total = computeBookingAmounts(basePrice, lines.filter((line) => !includedIds.has(line.addonId)).map((line) => line.price)).total;
    }
    const selectedService = patch.service ?? s.service;
    const selectedLicenceType = "licence_type" in patch ? patch.licence_type : s.licence_type;
    if (licenceFirstReservation(selectedService, selectedLicenceType, facts.hasFourWheelerDl) && (!licence.serviceCode || (patch.quoted_total ?? s.quoted_total) == null)) {
      throw reservationQuoteRequired();
    }
    const deposit = reservationDeposit(settings, selectedService, selectedLicenceType, facts.hasFourWheelerDl);
    const quotedTotal = Number(patch.quoted_total ?? s.quoted_total ?? patch.course_price ?? s.course_price);
    if (quotedTotal > 0 && deposit > quotedTotal) throw new BookingError(422, "deposit_exceeds_total", "The deposit exceeds this reservation total. Please choose another course.");
    patch.dp_amount = deposit;
    let update = client.from("funnel_instructor_shortages").update(patch)
      .eq("id", s.id).eq("status", "open").neq("payment_status", "paid");
    update = s.quoted_total == null ? update.is("quoted_total", null) : update.eq("quoted_total", s.quoted_total);
    if (previousCode) update = update.eq("licence->>serviceCode", previousCode);
    if (changingQuote) update = update.eq("payment_status", "not_started").is("payment_order_id", null);
    const { data: updated, error } = await update.select("id");
    if (error) throw error;
    if (!updated?.length) throw reservationChanged();
    return { status: "preferences_saved", shortageId: s.id, amount: deposit, summary: summariseWindows(prefs.value) };
  }

  // ───────────── create_order ─────────────
  if (body.action === "create_order") {
    if (s.payment_status === "paid") return { status: "paid", shortageId: s.id };
    await assertNoFunnelPurchase(client, s.phone_normalized);
    if (s.status !== "open") throw new BookingError(409, "not_open", "This request can't take a payment any more. Please start again.");
    if (!s.preferences) throw new BookingError(422, "preferences_required", "Please tell us when you'd like to learn first.");

    await assertNoCallbackLock(client, s.phone_normalized);
    const deposit = reservationDeposit(settings, s.service, s.licence_type, s.licence?.hasFourWheelerDl);
    const quotedTotal = Number(s.quoted_total ?? s.course_price);
    if (quotedTotal > 0 && deposit > quotedTotal) throw new BookingError(422, "deposit_exceeds_total", "The deposit exceeds this reservation total. Please choose another course.");
    const testMode = flow.payment_mode === "test";
    const gatewayEnv = funnelRazorpayEnv(deps.env, flow.payment_mode);
    const keyId = testMode ? "" : gatewayEnv("RAZORPAY_KEY_ID");
    const keySecret = testMode ? "" : gatewayEnv("RAZORPAY_KEY_SECRET");
    if (!testMode && (!keyId || !keySecret)) {
      throw new BookingError(500, "payment_not_configured", "Payments aren't available right now. Please try again later.");
    }

    if (!testMode) assertGatewayKey(flow.payment_mode, keyId);

    const rows = await ledger(client, s.id);
    if (rows.some((r) => r.status === "captured")) return { status: "paid", shortageId: s.id };

    const recoverDpOrder = async (candidate: Payment): Promise<boolean> => {
      if (testMode || !candidate.order_id) return false;
      const result = await dpGatewayRequest(deps, keyId, keySecret, `orders/${encodeURIComponent(candidate.order_id)}/payments`);
      const captured = result.items?.find((p: any) => p.status === "captured");
      if (captured) {
        const pay = await verifyCapturedPayment({
          orderId: candidate.order_id,
          paymentId: String(captured.id),
          amount: Number(candidate.amount),
          keyId,
          secret: keySecret,
          fetchFn: deps.fetchFn,
        });
        await completeDpPayment(
          deps,
          s,
          candidate,
          {
            orderId: candidate.order_id,
            paymentId: String(captured.id),
            method: typeof pay.method === "string" ? pay.method : null,
            rawPayment: pay,
            mode: candidate.mode,
          },
          settings,
        );
        return true;
      }
      if (result.items?.some((p: any) => p.status === "authorized")) throw dpRecoveryError();
      return false;
    };

    // Older sessions may have preferences and a base price but no complete
    // LL/DL quote. Recover a captured order if possible, but never offer a
    // fresh charge (including reuse of an unpaid order) on a base-only total.
    if (licenceFirstReservation(s.service, s.licence_type, s.licence?.hasFourWheelerDl) &&
        (!(Number(s.quoted_total) > 0) || !["rto_4w_ll", "rto_4w_ll_dl"].includes(s.licence?.serviceCode ?? ""))) {
      for (const prior of rows) {
        if (["live", "gateway_test"].includes(prior.mode) && ["created", "failed", "cancelled", "authorized"].includes(prior.status) &&
            prior.mode === flow.payment_mode && await recoverDpOrder(prior)) return { status: "paid", shortageId: s.id };
      }
      throw reservationQuoteRequired();
    }

    // A retry re-uses the same order (same amount, same mode): the customer can never be charged twice for one record.
    let order = rows.find(
      (r) => ["created", "failed", "cancelled", "authorized"].includes(r.status) && Number(r.amount) === deposit && r.mode === flow.payment_mode,
    );
    if (order) {
      if (await recoverDpOrder(order)) return { status: "paid", shortageId: s.id };
    } else {
      for (const old of rows.filter((r) => ["created", "failed", "cancelled", "authorized"].includes(r.status))) {
        if (!testMode && old.mode === flow.payment_mode && (await recoverDpOrder(old))) {
          return { status: "paid", shortageId: s.id };
        }
        await client.from("funnel_dp_payments").update({ status: "superseded", updated_at: now.toISOString() }).eq("id", old.id);
        await logPaymentEvent(client, s.id, old.id, "order_superseded", { reason: "amount or mode changed" });
      }
      if (testMode) {
        const orderId = `order_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const { data: created, error } = await client
          .from("funnel_dp_payments")
          .insert({
            shortage_id: s.id,
            client_session_id: sessionId,
            lead_id: s.lead_id,
            gateway: "razorpay",
            mode: flow.payment_mode,
            order_id: orderId,
            amount: deposit,
            currency: "INR",
            raw_order: null,
          })
          .select("*")
          .single();
        if (error) throw error;
        order = created as Payment;
        await logPaymentEvent(client, s.id, order.id, "order_created", { orderId, amount: deposit, mode: flow.payment_mode });
        await emit(deps, s, "priority_hold_initiated", { course_id: s.course_id, amount: deposit }, [s.id, orderId]);
      } else {
        let claim = rows.find((r) => r.status === "creating" && Number(r.amount) === deposit && r.mode === flow.payment_mode);
        let claimed = false;
        if (!claim) {
          for (const old of rows.filter((r) => r.status === "creating")) {
            const expMs = old.attempt_expires_at ? new Date(old.attempt_expires_at).getTime() : new Date(old.created_at).getTime() + DP_ORDER_LEASE_MS;
            if (now.getTime() < expMs) throw dpRecoveryError();
            if (old.mode === flow.payment_mode) {
              const { data: leasedOld, error: leaseOldErr } = await client
                .from("funnel_dp_payments")
                .update({ attempt_expires_at: new Date(now.getTime() + DP_ORDER_LEASE_MS).toISOString(), updated_at: now.toISOString() })
                .eq("id", old.id)
                .eq("status", "creating")
                .is("order_id", null)
                .lte("attempt_expires_at", now.toISOString())
                .select("*")
                .maybeSingle();
              if (leaseOldErr) throw leaseOldErr;
              if (!leasedOld) throw dpRecoveryError();
              const oldReceipt = `dp_${old.id}`;
              const oldLookup = await dpGatewayRequest(deps, keyId, keySecret, `orders?receipt=${encodeURIComponent(oldReceipt)}`);
              const oldMatches = (oldLookup.items ?? []).filter((o: any) => o.receipt === oldReceipt);
              if (oldMatches.length > 1) throw dpRecoveryError();
              if (oldMatches.length === 1 && typeof oldMatches[0]?.id === "string" && oldMatches[0].id.startsWith("order_")) {
                const recoveredOrderId = String(oldMatches[0].id);
                const { data: finalizedOld, error: finErr } = await client
                  .from("funnel_dp_payments")
                  .update({ order_id: recoveredOrderId, status: "created", raw_order: oldMatches[0], updated_at: now.toISOString() })
                  .eq("id", old.id)
                  .eq("status", "creating")
                  .select("*")
                  .single();
                if (finErr) throw finErr;
                if (await recoverDpOrder(finalizedOld as Payment)) return { status: "paid", shortageId: s.id };
              }
            }
            await client.from("funnel_dp_payments").update({ status: "superseded", updated_at: now.toISOString() }).eq("id", old.id).in("status", ["creating", "created"]);
            await logPaymentEvent(client, s.id, old.id, "order_superseded", { reason: "amount or mode changed" });
          }
          const { data: inserted, error: insertError } = await client
            .from("funnel_dp_payments")
            .insert({
              shortage_id: s.id,
              client_session_id: sessionId,
              lead_id: s.lead_id,
              gateway: "razorpay",
              mode: flow.payment_mode,
              order_id: null,
              status: "creating",
              amount: deposit,
              currency: "INR",
              attempt_expires_at: new Date(now.getTime() + DP_ORDER_LEASE_MS).toISOString(),
            })
            .select("*")
            .single();
          if (insertError && insertError.code !== "23505") throw insertError;
          claimed = !insertError;
          if (claimed) {
            claim = inserted as Payment;
          } else {
            const latest = await ledger(client, s.id);
            if (latest.some((r) => r.status === "captured")) return { status: "paid", shortageId: s.id };
            const existing = latest.find(
              (r) => ["created", "failed", "cancelled", "authorized"].includes(r.status) && Number(r.amount) === deposit && r.mode === flow.payment_mode,
            );
            if (existing) {
              if (await recoverDpOrder(existing)) return { status: "paid", shortageId: s.id };
              order = existing;
            } else {
              claim = latest.find((r) => r.status === "creating");
              if (!claim) throw dpRecoveryError();
            }
          }
        }
        if (!order && claim) {
          const receipt = `dp_${claim.id}`;
          const payload = {
            amount: Math.round(deposit * 100),
            currency: "INR",
            receipt,
            notes: { purpose: "dp_shortage", shortage_id: s.id },
          };
          let rawOrder: any;
          let recoveredFromReceipt = false;
          if (claimed) {
            rawOrder = await dpGatewayRequest(deps, keyId, keySecret, "orders", { method: "POST", body: JSON.stringify(payload) });
          } else {
            const expMs = claim.attempt_expires_at ? new Date(claim.attempt_expires_at).getTime() : new Date(claim.created_at).getTime() + DP_ORDER_LEASE_MS;
            if (now.getTime() < expMs) throw dpRecoveryError();
            const { data: leased, error: leaseError } = await client
              .from("funnel_dp_payments")
              .update({ attempt_expires_at: new Date(now.getTime() + DP_ORDER_LEASE_MS).toISOString(), updated_at: now.toISOString() })
              .eq("id", claim.id)
              .eq("status", "creating")
              .is("order_id", null)
              .lte("attempt_expires_at", now.toISOString())
              .select("*")
              .maybeSingle();
            if (leaseError) throw leaseError;
            if (!leased) throw dpRecoveryError();
            const lookup = await dpGatewayRequest(deps, keyId, keySecret, `orders?receipt=${encodeURIComponent(receipt)}`);
            const matches = (lookup.items ?? []).filter((o: any) => o.receipt === receipt);
            if (matches.length > 1) throw dpRecoveryError();
            if (matches.length === 1) {
              rawOrder = matches[0];
              recoveredFromReceipt = true;
            } else {
              rawOrder = await dpGatewayRequest(deps, keyId, keySecret, "orders", { method: "POST", body: JSON.stringify(payload) });
            }
          }
          if (typeof rawOrder?.id !== "string" || !rawOrder.id.startsWith("order_")) throw dpRecoveryError();
          const orderId = String(rawOrder.id);
          const { data: finalized, error: finalizeError } = await client
            .from("funnel_dp_payments")
            .update({ order_id: orderId, status: "created", raw_order: rawOrder, updated_at: now.toISOString() })
            .eq("id", claim.id)
            .eq("status", "creating")
            .select("*")
            .single();
          if (finalizeError) throw finalizeError;
          order = finalized as Payment;
          await logPaymentEvent(client, s.id, order.id, "order_created", { orderId, amount: deposit, mode: flow.payment_mode });
          await emit(deps, s, "priority_hold_initiated", { course_id: s.course_id, amount: deposit }, [s.id, orderId]);
          if (recoveredFromReceipt && (await recoverDpOrder(order))) return { status: "paid", shortageId: s.id };
        }
      }
    }
    let markPending = client.from("funnel_instructor_shortages")
      .update({ payment_status: "pending", payment_order_id: order!.order_id, dp_amount: deposit, updated_at: now.toISOString() })
      .eq("id", s.id).eq("status", "open").neq("payment_status", "paid");
    const licenceServiceCode = s.licence?.serviceCode;
    if (licenceServiceCode) {
      // Do not hand the order to the browser if the service/quote changed during order creation.
      markPending = markPending.eq("licence->>serviceCode", licenceServiceCode).eq("quoted_total", s.quoted_total);
    }
    const { data: opened, error: openError } = await markPending.select("id");
    if (openError) throw openError;
    if (!opened?.length) {
      if ((await loadShortage(client, s.id, sessionId)).payment_status === "paid") return { status: "paid", shortageId: s.id };
      throw reservationChanged();
    }
    return {
      shortageId: s.id,
      orderId: order!.order_id,
      amount: deposit,
      ...(licenceServiceCode ? { licenceServiceCode, quotedTotal } : {}),
      currency: "INR",
      mode: flow.payment_mode,
      key: keyId,
      prefill: await checkoutPrefill(client, s),
    };
  }

  // ───────────── report_payment ─────────────
  if (body.action === "report_payment") {
    const outcome = body.outcome === "failed" ? "failed" : body.outcome === "cancelled" ? "cancelled" : null;
    if (!outcome) throw new BookingError(422, "validation_error", "Unknown payment outcome.");
    const orderId = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id : "";
    const row = (await ledger(client, s.id)).find((r) => r.order_id === orderId);
    if (!row) throw new BookingError(404, "not_found", "We couldn't find that payment.");
    // A payment that already went through is never downgraded by a late or duplicate report.
    if (s.payment_status === "paid" || row.status === "captured" || row.status === "authorized") {
      await logPaymentEvent(client, s.id, row.id, "report_ignored_already_paid", { outcome });
      return { ok: true, ignored: true };
    }
    const err = body.error ?? {};
    await client
      .from("funnel_dp_payments")
      .update({
        status: outcome,
        attempts: (row.attempts ?? 0) + 1,
        failure_code: cleanText(err.code, 80) || null,
        failure_description: cleanText(err.description, 300) || null,
        failure_reason: cleanText(err.reason, 120) || null,
        updated_at: now.toISOString(),
      })
      .eq("id", row.id)
      .in("status", ["created", "failed", "cancelled"]);
    await client.from("funnel_instructor_shortages").update({ payment_status: outcome, updated_at: now.toISOString() }).eq("id", s.id).neq("payment_status", "paid");
    await logPaymentEvent(client, s.id, row.id, outcome === "cancelled" ? "checkout_cancelled" : "payment_failed", {
      code: cleanText(err.code, 80),
      description: cleanText(err.description, 300),
      reason: cleanText(err.reason, 120),
      paymentId: cleanText(err.payment_id, 80),
    });
    return { ok: true, retryable: true };
  }

  // ───────────── confirm ─────────────
  if (body.action === "confirm") {
    if (s.payment_status === "paid") {
      await logPaymentEvent(client, s.id, null, "duplicate_confirm", { paymentId: cleanText(body.razorpay_payment_id, 80) });
      // The money is already recorded. If the CRM lead is still outstanding, finish it (never duplicated: atomic claim).
      if (CRATIO_RETRYABLE.includes(s.cratio_status) && s.payment_id && s.preferences) {
        await sendCratioLead(deps, s, { paymentId: s.payment_id, orderId: s.payment_order_id ?? "", status: "captured", paidAtIso: now.toISOString() }, settings);
      }
      return { paid: true, alreadyPaid: true };
    }
    const orderId = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id : "";
    const paymentId = typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id : "";
    const signature = typeof body.razorpay_signature === "string" ? body.razorpay_signature : "";
    const row = (await ledger(client, s.id)).find((r) => r.order_id === orderId);
    if (!row || !orderId || !paymentId) {
      throw new BookingError(409, "payment_verification_failed", "This payment does not match the order that was created.");
    }
    if (!s.preferences) throw new BookingError(409, "not_open", "We couldn't match this payment to a complete request. Please contact us.");

    // Test approvals exist only while BOTH the order and the current config are in test mode.
    const testApproval = flow.payment_mode === "test" && row.mode === "test";
    if (testApproval) await assertNoCallbackLock(client, s.phone_normalized);
    let rawPayment: Record<string, unknown> | null = null;
    let method: string | null = null;
    if (!testApproval) {
      const gatewayEnv = funnelRazorpayEnv(deps.env, row.mode);
      const secret = gatewayEnv("RAZORPAY_KEY_SECRET");
      const keyId = gatewayEnv("RAZORPAY_KEY_ID");
      const fail = async (why: string) => {
        await logPaymentEvent(client, s.id, row.id, "verification_failed", { why, paymentId: cleanText(paymentId, 80) });
        throw new BookingError(409, "payment_verification_failed", "Payment verification failed.");
      };
      if (!secret || !keyId || !["live", "gateway_test"].includes(row.mode)) return await fail("not_live_or_unconfigured");
      if (!(await verifyRazorpaySignature(orderId, paymentId, signature, secret))) return await fail("bad_signature");
      assertGatewayKey(row.mode, keyId);
      const pay = await verifyCapturedPayment({ orderId, paymentId, amount: Number(row.amount), keyId, secret, fetchFn: deps.fetchFn });
      method = typeof pay.method === "string" ? pay.method : null;
      rawPayment = pay;
    }

    return await completeDpPayment(
      deps,
      s,
      row,
      { orderId, paymentId, method, rawPayment, mode: row.mode },
      settings,
    );
  }

  // ───────────── decline ─────────────
  if (body.action === "decline") {
    await assertNoFunnelPurchase(client, s.phone_normalized);
    if (s.status !== "open" || s.payment_status === "paid") return { status: s.status };
    const { data: updated, error } = await client
      .from("funnel_instructor_shortages")
      .update({ status: "declined", updated_at: now.toISOString() })
      .eq("id", s.id)
      .eq("status", "open")
      .neq("payment_status", "paid")
      .select("id");
    if (error) throw error;
    if (updated && updated.length > 0) {
      await emit(deps, s, "priority_hold_declined", { course_id: s.course_id, amount: Number(s.dp_amount) }, [s.id]);
    }
    return { status: "declined" };
  }

  throw new BookingError(422, "validation_error", "Unknown action.");
}
