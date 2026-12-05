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
//   * Nothing here touches Schedule, bookings, enrollments or the hosted payment functions.

import { BookingError } from "./errors.ts";
import { isLicenceType, outcomeReasonFromShortage, readLicenceFlowSettings, salesNoteFor } from "./licenceFlow.ts";
import { readCratioMapping } from "./cratioMapping.ts";
import { runAfterTokenPaid } from "./licenceActions.ts";
import { readBookingFlowConfig } from "./config.ts";
import { deriveHashedClientEventId, emitServerEvent } from "./funnelEvents.ts";
import { isUuid, resolveSessionLead } from "./slotHolds.ts";
import { istTodayISO } from "./validation.ts";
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
  licence?: { hasFourWheelerDl?: unknown; twoWheelerLicenseState?: unknown } | null;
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
  now?: () => Date;
}

interface Shortage {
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
  course_lessons: number | null;
  availability_requirements: { startDate?: string | null; preferredTimes?: string[] } | null;
  licence: { hasFourWheelerDl?: boolean | null; twoWheelerLicenseState?: string | null } | null;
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
  mode: string;
  order_id: string;
  payment_id: string | null;
  amount: number;
  status: string;
  attempts: number;
  created_at: string;
}

async function loadSettings(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "priority_hold").maybeSingle();
  return readDpSettings(data?.value);
}

async function loadFlow(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
  return readBookingFlowConfig(data?.value);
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

const CRATIO_RETRYABLE = ["not_attempted", "failed"];

/** Creates the CRM lead once. Returns the status written to the record. Never throws. */
async function sendCratioLead(deps: DpDeps, s: Shortage, pay: { paymentId: string; orderId: string; status: string; paidAtIso: string }, settings: ReturnType<typeof readDpSettings>): Promise<string> {
  const client = deps.client;
  try {
    if (!settings.cratioEnabled) {
      await client.from("funnel_instructor_shortages").update({ cratio_status: "disabled", updated_at: new Date().toISOString() }).eq("id", s.id).in("cratio_status", CRATIO_RETRYABLE);
      return "disabled";
    }
    // Cratio leads are created through the webhook only (its keys are mapped inside the CRM).
    const url = deps.env("CRATIO_DP_WEBHOOK_URL") || deps.env("CRATIO_WEBHOOK_URL") || deps.env("VITE_CRATIO_WEBHOOK_URL");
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

    const note = {
      amountRupees: Number(row.dp_amount),
      reason: row.shortage_reason,
      preferences: prefs,
      paymentId: pay.paymentId,
      paidAtIst: formatIst(new Date(pay.paidAtIso)),
      course: row.course_name ? { name: row.course_name, price: row.course_price == null ? null : Number(row.course_price), totalLessons: row.course_lessons } : null,
      location: { label: row.location_label, latitude: row.latitude, longitude: row.longitude },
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
        course: row.course_name ? { name: row.course_name, price: row.course_price == null ? null : Number(row.course_price), totalLessons: row.course_lessons } : null,
        fourWheelerDl: four,
        twoWheelerDl: twoState === null ? null : twoState === "active_dl",
        payment: { paymentId: pay.paymentId, orderId: pay.orderId, status: pay.status, gateway: "razorpay", paidAtIso: pay.paidAtIso },
        attribution: { utmSource: l.utm_source, utmMedium: l.utm_medium, utmCampaign: l.utm_campaign, utmContent: l.utm_content, gclid: l.gclid },
        leadDateIso: pay.paidAtIso,
      },
      settings.cratioKeys,
    );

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
      const res = await deps.fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload), signal: controller.signal });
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

// ───────────────────────── the handler ─────────────────────────

export async function handleDp(body: DpBody, deps: DpDeps): Promise<Record<string, unknown>> {
  const client = deps.client;
  const settings = await loadSettings(client);

  if (body.action === "config") {
    const flow = await loadFlow(client);
    return { enabled: settings.enabled, amount: settings.amount, paymentMode: flow.payment_mode };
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
    return {
      shortageId: s.id,
      reason: s.shortage_reason,
      status: s.status,
      paymentStatus: s.payment_status,
      amount: Number(s.dp_amount),
      message: dpPopupMessage(s.shortage_reason, Number(s.dp_amount)),
      preferencesSaved: s.preferences !== null,
      preferencesSummary: s.preferences ? summariseWindows(s.preferences) : null,
      course: s.course_id ? { id: s.course_id, name: s.course_name, price: s.course_price == null ? null : Number(s.course_price), lessons: s.course_lessons } : null,
      // The numbers on the payment page come from here, never from the browser.
      breakdown: dpBreakdown(Number(s.dp_amount), s.course_id && s.course_price != null ? Number(s.course_price) : null),
    };
  }

  // ───────────── save_preferences ─────────────
  if (body.action === "save_preferences") {
    if (s.status !== "open" || s.payment_status === "paid") {
      throw new BookingError(409, "not_open", "This request is already complete.");
    }
    const leadId = await resolveSessionLead(client, sessionId); // 422 lead_required when not captured
    const prefs = normalizeDpPreferences(body.preferences, istTodayISO());
    if (!prefs.ok) throw new BookingError(422, "validation_error", prefs.message);

    const { data: lead, error: leadError } = await client.from("funnel_leads").select("name, email, phone_normalized, locality").eq("id", leadId).maybeSingle();
    if (leadError) throw leadError;
    if (!lead?.phone_normalized) throw new BookingError(422, "lead_required", "Please share your details first.");

    const patch: Record<string, unknown> = {
      lead_id: leadId,
      contact_name: lead.name ?? null,
      contact_email: lead.email ?? null,
      phone_normalized: lead.phone_normalized,
      preferences: prefs.value,
      preferences_submitted_at: now.toISOString(),
      licence: sanitizeLicence(body.licence),
      ...(isLicenceType(body.licence_type) ? { licence_type: body.licence_type } : {}),
      ...(body.service === "CLASSES_ONLY" || body.service === "CLASSES_AND_RTO" ? { service: body.service } : {}),
      outcome_reason: outcomeReasonFromShortage(String(s.shortage_reason)),
      updated_at: now.toISOString(),
    };
    const place = cleanText(body.locality, 160);
    if (place && !s.location_label) patch.location_label = place;
    else if (!s.location_label && lead.locality) patch.location_label = lead.locality;

    // The course (name, price, lessons) always comes from the courses table, never from the browser.
    if (!s.course_id && isUuid(body.course_id)) {
      const { data: course } = await client.from("Courses").select("id, name, price, total_lessons, duration").eq("id", body.course_id).or("enabled.is.null,enabled.eq.true").maybeSingle();
      if (course) {
        patch.course_id = course.id;
        patch.course_name = course.name ?? null;
        patch.course_price = course.price == null ? null : Number(course.price);
        patch.course_lessons = Number(course.total_lessons) || Number(course.duration) || null;
      }
    }
    const { error } = await client.from("funnel_instructor_shortages").update(patch).eq("id", s.id).eq("status", "open");
    if (error) throw error;
    return { status: "preferences_saved", shortageId: s.id, amount: Number(s.dp_amount), summary: summariseWindows(prefs.value) };
  }

  // ───────────── create_order ─────────────
  if (body.action === "create_order") {
    if (s.payment_status === "paid") return { status: "paid", shortageId: s.id };
    if (s.status !== "open") throw new BookingError(409, "not_open", "This request can't take a payment any more. Please start again.");
    if (!s.preferences) throw new BookingError(422, "preferences_required", "Please tell us when you'd like to learn first.");

    const flow = await loadFlow(client);
    const testMode = flow.payment_mode === "test";
    const keyId = testMode ? "" : deps.env("RAZORPAY_KEY_ID");
    const keySecret = testMode ? "" : deps.env("RAZORPAY_KEY_SECRET");
    if (!testMode && (!keyId || !keySecret)) {
      throw new BookingError(500, "payment_not_configured", "Payments aren't available right now. Please try again later.");
    }

    const rows = await ledger(client, s.id);
    if (rows.some((r) => r.status === "captured" || r.status === "authorized")) return { status: "paid", shortageId: s.id };
    // A retry re-uses the same order (same amount, same mode): the customer can never be charged twice for one record.
    let order = rows.find((r) => ["created", "failed", "cancelled"].includes(r.status) && Number(r.amount) === settings.amount && r.mode === flow.payment_mode);
    if (!order) {
      for (const old of rows.filter((r) => ["created", "failed"].includes(r.status))) {
        await client.from("funnel_dp_payments").update({ status: "cancelled", updated_at: now.toISOString() }).eq("id", old.id);
        await logPaymentEvent(client, s.id, old.id, "order_superseded", { reason: "amount or mode changed" });
      }
      let orderId: string;
      let rawOrder: unknown = null;
      if (testMode) {
        orderId = `order_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      } else {
        const res = await deps.fetchFn("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: { Authorization: razorpayAuth(keyId, keySecret), "Content-Type": "application/json" },
          body: JSON.stringify({
            amount: Math.round(settings.amount * 100),
            currency: "INR",
            receipt: `dp_${s.id.slice(0, 8)}`,
            notes: { purpose: "dp_shortage", shortage_id: s.id },
          }),
        });
        if (!res.ok) {
          console.error("dp: razorpay_order_failed", res.status);
          throw new BookingError(502, "payment_unavailable", "We couldn't start the payment. Please try again.");
        }
        rawOrder = await res.json();
        orderId = String((rawOrder as { id: string }).id);
      }
      const { data: created, error } = await client
        .from("funnel_dp_payments")
        .insert({
          shortage_id: s.id,
          client_session_id: sessionId,
          lead_id: s.lead_id,
          gateway: "razorpay",
          mode: flow.payment_mode,
          order_id: orderId,
          amount: settings.amount,
          currency: "INR",
          raw_order: rawOrder,
        })
        .select("*")
        .single();
      if (error) throw error;
      order = created as Payment;
      await logPaymentEvent(client, s.id, order.id, "order_created", { orderId, amount: settings.amount, mode: flow.payment_mode });
      await emit(deps, s, "priority_hold_initiated", { course_id: s.course_id, amount: settings.amount }, [s.id, orderId]);
    }
    await client
      .from("funnel_instructor_shortages")
      .update({ payment_status: "pending", payment_order_id: order.order_id, dp_amount: settings.amount, updated_at: now.toISOString() })
      .eq("id", s.id)
      .neq("payment_status", "paid");
    return {
      shortageId: s.id,
      orderId: order.order_id,
      amount: settings.amount,
      currency: "INR",
      mode: flow.payment_mode,
      key: keyId,
      prefill: { name: s.contact_name ?? "", email: s.contact_email ?? "", phone: s.phone_normalized ?? "" },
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

    const flow = await loadFlow(client);
    // Test approvals exist only while BOTH the order and the current config are in test mode.
    const testApproval = flow.payment_mode === "test" && row.mode === "test";
    let gatewayStatus = "captured";
    let rawPayment: Record<string, unknown> | null = null;
    let method: string | null = null;
    if (!testApproval) {
      const secret = deps.env("RAZORPAY_KEY_SECRET");
      const keyId = deps.env("RAZORPAY_KEY_ID");
      const fail = async (why: string) => {
        await logPaymentEvent(client, s.id, row.id, "verification_failed", { why, paymentId: cleanText(paymentId, 80) });
        throw new BookingError(409, "payment_verification_failed", "Payment verification failed.");
      };
      if (!secret || !keyId || row.mode !== "live") return await fail("not_live_or_unconfigured");
      if (!(await verifyRazorpaySignature(orderId, paymentId, signature, secret))) return await fail("bad_signature");
      // Re-read the order and the payment from Razorpay: what we asked for must be what was paid.
      const [orderRes, payRes] = await Promise.all([
        deps.fetchFn(`https://api.razorpay.com/v1/orders/${orderId}`, { headers: { Authorization: razorpayAuth(keyId, secret) } }),
        deps.fetchFn(`https://api.razorpay.com/v1/payments/${paymentId}`, { headers: { Authorization: razorpayAuth(keyId, secret) } }),
      ]);
      if (!orderRes.ok || !payRes.ok) throw new BookingError(502, "payment_unavailable", "We couldn't confirm your payment yet. Please try again in a moment.");
      const order = await orderRes.json();
      const pay = await payRes.json();
      const expectedPaise = Math.round(Number(row.amount) * 100);
      if (Number(order.amount) !== expectedPaise || String(order.currency || "INR") !== "INR") return await fail("order_mismatch");
      if (String(pay.order_id) !== orderId || Number(pay.amount) !== expectedPaise || String(pay.currency || "INR") !== "INR") return await fail("payment_mismatch");
      if (!["captured", "authorized"].includes(String(pay.status))) return await fail(`status_${String(pay.status)}`);
      gatewayStatus = String(pay.status);
      method = typeof pay.method === "string" ? pay.method : null;
      rawPayment = pay as Record<string, unknown>;
    }

    // Mark paid exactly once: only one request can flip the record, whatever the number of callbacks or retries.
    const paidAtIso = now.toISOString();
    const { data: won, error: claimError } = await client
      .from("funnel_instructor_shortages")
      .update({ payment_status: "paid", status: "paid", payment_id: paymentId, payment_order_id: orderId, paid_at: paidAtIso, updated_at: paidAtIso })
      .eq("id", s.id)
      .neq("payment_status", "paid")
      .select("id");
    if (claimError) throw claimError;
    if (!won || won.length === 0) {
      await logPaymentEvent(client, s.id, row.id, "duplicate_confirm", { paymentId: cleanText(paymentId, 80), raced: true });
      return { paid: true, alreadyPaid: true };
    }
    try {
      await client
        .from("funnel_dp_payments")
        .update({ status: gatewayStatus, payment_id: paymentId, method, raw_payment: rawPayment, attempts: (row.attempts ?? 0) + 1, paid_at: paidAtIso, failure_code: null, failure_description: null, failure_reason: null, updated_at: paidAtIso })
        .eq("id", row.id);
    } catch (e) {
      console.error("dp: ledger_update_failed", e instanceof Error ? e.message : e);
    }
    await logPaymentEvent(client, s.id, row.id, "payment_captured", { paymentId: cleanText(paymentId, 80), gatewayStatus, mode: row.mode });
    await emit(deps, s, "priority_hold_paid", { course_id: s.course_id, amount: Number(s.dp_amount) }, [s.id, paymentId]);

    const cratio = await sendCratioLead(deps, s, { paymentId, orderId, status: gatewayStatus, paidAtIso }, settings);
    await runAfterTokenPaid({ client, env: deps.env, fetchFn: deps.fetchFn as typeof fetch }, s.id);
    console.log("dp: paid", { id: s.id, cratio });
    return { paid: true };
  }

  // ───────────── decline ─────────────
  if (body.action === "decline") {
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
