// The logic behind the `priority-hold` edge function. Dependencies (database client, fetch, environment,
// user agent) are injected so the same code runs under the Node test harness.
//
// Priority hold: the "I can't find a preferred slot" path.
//
//   action "config"            -> is the feature on, and what is the deposit (public, cheap)
//   action "save_preferences"  -> store the days/times that would work (the supply-shortage signal)
//   action "create_order"      -> create the refundable deposit order (server sets the amount)
//   action "confirm"           -> verify the payment, mark paid, create the CRM lead
//   action "decline"           -> the customer chose not to pay
//
// Safety:
//   * OFF by default (app_settings.priority_hold.enabled). The CRM lead is a SECOND switch
//     (cratio_enabled), also off by default, so no real CRM lead appears by accident.
//   * The amount is never taken from the browser. A paid row can only be reached through a verified
//     payment: in live mode the Razorpay signature is checked and the order amount is re-read from
//     Razorpay; test approval exists only while booking_flow.payment_mode = "test".
//   * Needs a captured lead (same rule as slot holds). Nothing here touches Schedule, bookings, the
//     payment table or enrollments, and it does not use the hosted payment functions.
//   * Confirm is idempotent: a second confirm returns "already paid" and never creates a second CRM lead.

import { draftOwnsLeadFor } from "./leadOwnership.ts";
import { loadPickup, pinFields } from "./cratioPickup.ts";
import { cratioHeaders } from "./cratioWebhook.ts";
import { BookingError } from "./errors.ts";
import { readBookingFlowConfig } from "./config.ts";
import { checkoutPrefill } from "./checkoutPrefill.ts";
import { deriveHashedClientEventId, emitServerEvent } from "./funnelEvents.ts";
import { buildCratioPayload } from "./leadAttribution.ts";
import { syncDraftForPhone } from "./leadDraftStore.ts";
import { hasFunnelRestCredentials } from "./cratioFunnelRest.ts";
import { assertNoFunnelPurchase, findFunnelPurchase } from "./funnelPurchase.ts";
import { assertNoCallbackLock } from "./callbackLock.ts";
import { isUuid, resolveSessionLead } from "./slotHolds.ts";
import { isValidDateISO } from "./validation.ts";
import {
  buildAdditionalNote,
  buildPriorityHoldCratioBase,
  cleanText,
  normalizePreferences,
  readPriorityHoldSettings,
  summarisePreferences,
  type NormalizedPreferences,
} from "./priorityHold.ts";

export interface PriorityHoldBody {
  action?: string;
  client_session_id?: string | null;
  course_id?: string | null;
  priority_hold_id?: string | null;
  preferences?: unknown;
  attempted?: { start_date?: unknown; times?: unknown } | null;
  locality?: unknown;
  has_a_DL?: unknown;
  razorpay_order_id?: unknown;
  razorpay_payment_id?: unknown;
  razorpay_signature?: unknown;
}

// deno-lint-ignore no-explicit-any
type Db = any;

export interface PriorityHoldDeps {
  client: Db;
  fetchFn: typeof fetch;
  env: (name: string) => string;
  userAgent: string | null;
}

interface HoldRow {
  id: string;
  lead_id: string | null;
  client_session_id: string;
  course_id: string;
  phone_normalized: string;
  contact_name: string | null;
  contact_email: string | null;
  locality: string | null;
  latitude?: number | null;
  longitude?: number | null;
  status: string;
  flexible: boolean;
  has_four_wheeler_dl: boolean | null;
  attempted_start_date: string | null;
  attempted_times: string | null;
  amount: number;
  payment_mode: string | null;
  gateway_order_id: string | null;
  gateway_payment_id: string | null;
  cratio_sync_status: string | null;
}

const OPEN = ["preferences_saved", "payment_pending"];

async function loadSettings(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "priority_hold").maybeSingle();
  return readPriorityHoldSettings(data?.value);
}

async function loadFlow(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
  return readBookingFlowConfig(data?.value);
}

async function loadHold(client: Db, id: unknown, sessionId: string): Promise<HoldRow> {
  if (!isUuid(id)) throw new BookingError(422, "validation_error", "We couldn't find your request. Please start again.");
  const { data, error } = await client
    .from("funnel_priority_holds")
    .select("*")
    .eq("id", id)
    .eq("client_session_id", sessionId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new BookingError(404, "not_found", "We couldn't find your request. Please start again.");
  return data as HoldRow;
}

async function emit(
  deps: PriorityHoldDeps,
  hold: { client_session_id: string; lead_id: string | null },
  eventName: "supply_gap_logged" | "priority_hold_initiated" | "priority_hold_paid" | "priority_hold_declined",
  properties: Record<string, unknown>,
  keyParts: string[],
) {
  try {
    await emitServerEvent(deps.client, {
      eventName,
      clientSessionId: hold.client_session_id,
      leadId: hold.lead_id,
      occurredAt: new Date().toISOString(),
      properties,
      clientEventId: await deriveHashedClientEventId(eventName, ...keyParts),
      userAgent: deps.userAgent,
    });
  } catch (e) {
    console.error("priority-hold: event_failed", eventName, e instanceof Error ? e.message : e);
  }
}

export async function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string, secret: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === signature;
}

async function postJson(deps: PriorityHoldDeps, url: string, payload: unknown): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await deps.fetchFn(url, {
      method: "POST",
      headers: cratioHeaders(url, deps.env),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return response.status >= 200 && response.status < 300;
  } catch (e) {
    console.error("priority-hold: cratio_post_failed", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Creates the CRM lead once. Returns the status written to the row. */
async function sendCratioLead(deps: PriorityHoldDeps, hold: HoldRow, settings: { cratioEnabled: boolean }): Promise<string> {
  if (!settings.cratioEnabled) return "disabled";
  if (hasFunnelRestCredentials(deps.env)) return "draft_owned";
  const purchase = await findFunnelPurchase(deps.client, hold.phone_normalized);
  if (purchase && (purchase.stage !== "dp_paid" || purchase.id !== hold.id)) return "purchase_locked";
  // ONE lead system: a 4W DL holder in the draft sender's scope gets the draft's lead, not this one.
  if (hold.has_four_wheeler_dl === true && (await draftOwnsLeadFor(deps.client, "dl", hold.phone_normalized))) return "draft_owned";
  const url = deps.env("CRATIO_WEBHOOK_URL") || deps.env("VITE_CRATIO_WEBHOOK_URL");
  if (!url) return "not_configured";
  const client = deps.client;

  // Claim: only one request may send. A second confirm finds it claimed and does nothing.
  const { data: claimed, error: claimError } = await client
    .from("funnel_priority_holds")
    .update({ cratio_sync_status: "sending", updated_at: new Date().toISOString() })
    .eq("id", hold.id)
    .is("cratio_sync_status", null)
    .select("id");
  if (claimError) throw claimError;
  if (!claimed || claimed.length === 0) return hold.cratio_sync_status ?? "in_progress";

  const [{ data: prefRows }, { data: course }, { data: lead }] = await Promise.all([
    client.from("funnel_priority_hold_preferences").select("day_of_week, time_slot").eq("priority_hold_id", hold.id),
    client.from("Courses").select("name, price, total_lessons, duration").eq("id", hold.course_id).maybeSingle(),
    hold.lead_id
      ? client
          .from("funnel_leads")
          .select("utm_source, utm_medium, utm_campaign, first_utm_source, first_utm_medium, first_utm_campaign")
          .eq("id", hold.lead_id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  const preferences: NormalizedPreferences = {
    flexible: hold.flexible,
    slots: ((prefRows ?? []) as Array<{ day_of_week: number; time_slot: string }>).map((r) => ({
      day: Number(r.day_of_week),
      timeSlot: r.time_slot as never,
    })),
  };
  const note = buildAdditionalNote({
    amount: Number(hold.amount),
    preferences,
    attemptedTimes: hold.attempted_times ? hold.attempted_times.split(",") : [],
    attemptedStartDate: hold.attempted_start_date,
    courseName: course?.name ?? null,
  });
  const totalLessons = Number(course?.total_lessons) || Number(course?.duration) || null;
  const base = buildPriorityHoldCratioBase({
    name: hold.contact_name ?? "",
    email: hold.contact_email ?? "",
    phone10: hold.phone_normalized,
    locality: hold.locality ?? "",
    amountPaid: Number(hold.amount),
    note,
    course: { name: String(course?.name ?? ""), price: course?.price == null ? null : Number(course.price), totalLessons },
    hasFourWheelerDl: hold.has_four_wheeler_dl,
  });
  const l = (lead ?? {}) as Record<string, string | null>;
  const payload = buildCratioPayload(
    { utm_source: l.utm_source ?? "", utm_medium: l.utm_medium ?? "", utm_campaign: l.utm_campaign ?? "" } as never,
    { first_utm_source: l.first_utm_source ?? "", first_utm_medium: l.first_utm_medium ?? "", first_utm_campaign: l.first_utm_campaign ?? "" } as never,
    base,
    new Date().toISOString(),
  );
  Object.assign(payload, pinFields(hold));
  const ok = await postJson(deps, url, payload);
  const status = ok ? "sent" : "failed";
  await client
    .from("funnel_priority_holds")
    .update({ cratio_sync_status: status, cratio_note: note, updated_at: new Date().toISOString() })
    .eq("id", hold.id);
  return status;
}

/** Runs one action. Returns the JSON body, or throws a BookingError (mapped to an HTTP error by the caller). */
export async function handlePriorityHold(body: PriorityHoldBody, deps: PriorityHoldDeps): Promise<Record<string, unknown>> {
  const client = deps.client;
  const settings = await loadSettings(client);

  if (body.action === "config") {
    const flow = await loadFlow(client);
    return { enabled: settings.enabled, amount: settings.amount, paymentMode: flow.payment_mode };
  }

  if (!settings.enabled) {
    throw new BookingError(403, "feature_disabled", "This option isn't available right now.");
  }
  const sessionId = body.client_session_id;
  if (!isUuid(sessionId)) {
    throw new BookingError(422, "validation_error", "We couldn't identify your session. Please refresh the page and try again.");
  }

  // ───────────── save_preferences ─────────────
  if (body.action === "save_preferences") {
    const leadId = await resolveSessionLead(client, sessionId); // 422 lead_required when not captured
    if (!isUuid(body.course_id)) throw new BookingError(422, "validation_error", "Please choose a course first.");
    const prefs = normalizePreferences(body.preferences);
    if (!prefs.ok) throw new BookingError(422, "validation_error", prefs.message);

    const { data: course } = await client
      .from("Courses")
      .select("id, code")
      .eq("id", body.course_id)
      .or("enabled.is.null,enabled.eq.true")
      .maybeSingle();
    if (!course) throw new BookingError(404, "course_not_found", "This course is not available.");

    const { data: lead, error: leadError } = await client
      .from("funnel_leads")
      .select("name, email, phone_normalized, locality")
      .eq("id", leadId)
      .maybeSingle();
    if (leadError) throw leadError;
    if (!lead?.phone_normalized) throw new BookingError(422, "lead_required", "Please share your details first.");

    // Already paid for this course in this session: nothing more to take.
    const { data: paid } = await client
      .from("funnel_priority_holds")
      .select("id")
      .eq("client_session_id", sessionId)
      .eq("course_id", body.course_id)
      .eq("status", "paid")
      .limit(1);
    if (paid && paid.length > 0) return { status: "paid", priorityHoldId: paid[0].id };

    const attemptedTimes = Array.isArray(body.attempted?.times)
      ? (body.attempted!.times as unknown[])
          .filter((t): t is string => typeof t === "string" && /^\d{2}:\d{2}$/.test(t))
          .slice(0, 3)
      : [];
    const attemptedStart =
      typeof body.attempted?.start_date === "string" && isValidDateISO(body.attempted.start_date)
        ? body.attempted.start_date
        : null;
    const pickup = await loadPickup(client, leadId);
    const fields = {
      lead_id: leadId,
      phone_normalized: lead.phone_normalized,
      contact_name: lead.name ?? null,
      contact_email: lead.email ?? null,
      locality: pickup?.label || cleanText(body.locality, 500) || lead.locality || null,
      latitude: pickup?.latitude ?? null,
      longitude: pickup?.longitude ?? null,
      flexible: prefs.value.flexible,
      has_four_wheeler_dl: typeof body.has_a_DL === "boolean" ? body.has_a_DL : null,
      attempted_start_date: attemptedStart,
      attempted_times: attemptedTimes.join(",") || null,
      amount: settings.amount,
      updated_at: new Date().toISOString(),
    };

    // Replace the open request (re-submitting never duplicates), or create it.
    const { data: open } = await client
      .from("funnel_priority_holds")
      .select("id, status")
      .eq("client_session_id", sessionId)
      .eq("course_id", body.course_id)
      .in("status", OPEN)
      .maybeSingle();
    let holdId: string;
    if (open) {
      holdId = String(open.id);
      const { error } = await client.from("funnel_priority_holds").update(fields).eq("id", holdId);
      if (error) throw error;
      const { error: delError } = await client.from("funnel_priority_hold_preferences").delete().eq("priority_hold_id", holdId);
      if (delError) throw delError;
    } else {
      const { data: created, error } = await client
        .from("funnel_priority_holds")
        .insert({ ...fields, client_session_id: sessionId, course_id: body.course_id })
        .select("id")
        .single();
      if (error) throw error;
      holdId = String(created.id);
    }
    const { error: prefError } = await client.from("funnel_priority_hold_preferences").insert(
      prefs.value.slots.map((s) => ({ priority_hold_id: holdId, day_of_week: s.day, time_slot: s.timeSlot })),
    );
    if (prefError) throw prefError;

    // The supply shortage, recorded the moment the customer tells us what they need.
    const summary = summarisePreferences(prefs.value);
    await emit(
      deps,
      { client_session_id: sessionId, lead_id: leadId },
      "supply_gap_logged",
      {
        course_id: String(body.course_id),
        cause: "customer_no_preferred_slot",
        supply_kind: "customer_declared",
        requested_date: attemptedStart,
        requested_window: summary.slice(0, 190),
        preferred_times: attemptedTimes.join(","),
        failure_reason: "no_preferred_slot",
      },
      [holdId, summary],
    );
    return { status: "preferences_saved", priorityHoldId: holdId, amount: settings.amount, summary };
  }

  // Every action below works on an existing request that belongs to this session.
  const hold = await loadHold(client, body.priority_hold_id, sessionId);

  // ───────────── create_order ─────────────
  if (body.action === "create_order") {
    if (hold.status === "paid") return { status: "paid", priorityHoldId: hold.id };
    await assertNoFunnelPurchase(client, hold.phone_normalized);
    await assertNoCallbackLock(client, hold.phone_normalized);
    if (!OPEN.includes(hold.status)) {
      throw new BookingError(409, "not_open", "This request can't take a payment any more. Please start again.");
    }
    const flow = await loadFlow(client);
    const testMode = flow.payment_mode === "test";
    const keyId = testMode ? "" : deps.env("RAZORPAY_KEY_ID");
    const keySecret = testMode ? "" : deps.env("RAZORPAY_KEY_SECRET");
    if (!testMode && (!keyId || !keySecret)) {
      throw new BookingError(500, "payment_not_configured", "Payments aren't available right now. Please try again later.");
    }

    // A retry re-uses the same order (same amount, same mode).
    let orderId = hold.gateway_order_id;
    if (!orderId || Number(hold.amount) !== settings.amount || hold.payment_mode !== flow.payment_mode) {
      if (testMode) {
        orderId = `order_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      } else {
        const res = await deps.fetchFn("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: { Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            amount: Math.round(settings.amount * 100),
            currency: "INR",
            receipt: `ph_${hold.id.slice(0, 8)}`,
            notes: { purpose: "priority_hold", priority_hold_id: hold.id },
          }),
        });
        if (!res.ok) {
          console.error("priority-hold: razorpay_order_failed", res.status);
          throw new BookingError(502, "payment_unavailable", "We couldn't start the payment. Please try again.");
        }
        orderId = String((await res.json()).id);
      }
      const { error } = await client
        .from("funnel_priority_holds")
        .update({
          status: "payment_pending",
          amount: settings.amount,
          payment_mode: flow.payment_mode,
          gateway_order_id: orderId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", hold.id)
        .in("status", OPEN);
      if (error) throw error;
      await emit(deps, hold, "priority_hold_initiated", { course_id: hold.course_id, amount: settings.amount }, [hold.id, orderId]);
    }
    return {
      priorityHoldId: hold.id,
      orderId,
      amount: settings.amount,
      currency: "INR",
      mode: flow.payment_mode,
      key: keyId,
      prefill: await checkoutPrefill(client, hold),
    };
  }

  // ───────────── confirm ─────────────
  if (body.action === "confirm") {
    if (hold.status === "paid") return { paid: true, alreadyPaid: true };
    if (hold.status !== "payment_pending" || !hold.gateway_order_id) {
      throw new BookingError(409, "not_open", "We couldn't match this payment to a request. Please contact us.");
    }
    const orderId = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id : "";
    const paymentId = typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id : "";
    const signature = typeof body.razorpay_signature === "string" ? body.razorpay_signature : "";
    if (!orderId || !paymentId || orderId !== hold.gateway_order_id) {
      throw new BookingError(409, "payment_verification_failed", "This payment does not match the order that was created.");
    }

    const flow = await loadFlow(client);
    // Test approvals exist only while BOTH the order and the current config are in test mode.
    const testApproval = flow.payment_mode === "test" && hold.payment_mode === "test";
    if (testApproval) await assertNoCallbackLock(client, hold.phone_normalized);
    if (!testApproval) {
      const secret = deps.env("RAZORPAY_KEY_SECRET");
      const keyId = deps.env("RAZORPAY_KEY_ID");
      if (!secret || !keyId || hold.payment_mode !== "live" || !(await verifyRazorpaySignature(orderId, paymentId, signature, secret))) {
        throw new BookingError(409, "payment_verification_failed", "Payment signature verification failed.");
      }
      // Re-read the order from Razorpay: the amount and currency must be what we asked for.
      const res = await deps.fetchFn(`https://api.razorpay.com/v1/orders/${orderId}`, {
        headers: { Authorization: `Basic ${btoa(`${keyId}:${secret}`)}` },
      });
      if (!res.ok) throw new BookingError(502, "payment_unavailable", "We couldn't confirm your payment yet. Please try again in a moment.");
      const order = await res.json();
      if (Number(order.amount) !== Math.round(Number(hold.amount) * 100) || String(order.currency || "INR") !== "INR") {
        throw new BookingError(409, "payment_verification_failed", "Order amount mismatch with gateway.");
      }
    }

    // Mark paid exactly once.
    const { data: updated, error } = await client
      .from("funnel_priority_holds")
      .update({
        status: "paid",
        gateway_payment_id: paymentId,
        paid_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", hold.id)
      .eq("status", "payment_pending")
      .select("id");
    if (error) throw error;
    if (!updated || updated.length === 0) return { paid: true, alreadyPaid: true };

    await emit(deps, hold, "priority_hold_paid", { course_id: hold.course_id, amount: Number(hold.amount) }, [hold.id, paymentId]);
    let cratio = "skipped";
    try {
      await syncDraftForPhone(client, hold.phone_normalized);
      cratio = await sendCratioLead(deps, hold, settings);
    } catch (e) {
      // The payment is recorded; a CRM problem must never lose it. The team can see cratio_sync_status.
      console.error("priority-hold: cratio_failed", e instanceof Error ? e.message : e);
      cratio = "failed";
    }
    console.log("priority-hold: paid", { id: hold.id, cratio });
    return { paid: true };
  }

  // ───────────── decline ─────────────
  if (body.action === "decline") {
    await assertNoFunnelPurchase(client, hold.phone_normalized);
    if (!OPEN.includes(hold.status)) return { status: hold.status };
    const { data: updated, error } = await client
      .from("funnel_priority_holds")
      .update({ status: "declined", updated_at: new Date().toISOString() })
      .eq("id", hold.id)
      .in("status", OPEN)
      .select("id");
    if (error) throw error;
    if (updated && updated.length > 0) {
      await emit(deps, hold, "priority_hold_declined", { course_id: hold.course_id, amount: Number(hold.amount) }, [hold.id]);
    }
    return { status: "declined" };
  }

  throw new BookingError(422, "validation_error", "Unknown action.");
}
