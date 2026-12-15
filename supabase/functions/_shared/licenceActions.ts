// What happens after the money is in, for the LL / DL classes funnel (see licenceFlow.ts).
// Everything here runs through the outbox: idempotent, independent, retryable, and never able to fail a payment.

import { syncDraftAfterBooking, syncDraftAfterShortage } from "./leadDraftStore.ts";
import { enqueue, processOutbox, type HandlerResult, type OutboxHandlers, type OutboxRow } from "./outbox.ts";
import { buildFunnelLead, readCratioMapping } from "./cratioMapping.ts";
import { isLicenceType, readLicenceFlowSettings, salesNoteFor, type LicenceType } from "./licenceFlow.ts";

/** A booking made with "Bring my own LL" (recorded in the booking's qualification). */
export const isOwnLl = (b: { qualification?: { ownLicence?: unknown } | null } | null | undefined): boolean => b?.qualification?.ownLicence === true;
import {
  cratioDlHolderSalesFollowUp,
  cratioRtoAndClassDpPaidLeads,
  cratioRtoAndClassFullPaymentLead,
  cratioRtoOnlyFullPaymentLead,
  runAnchor,
} from "./cratioAnchors.ts";

// deno-lint-ignore no-explicit-any
type Db = any;
export interface ActionDeps {
  client: Db;
  env: (name: string) => string | undefined;
  fetchFn: typeof fetch;
  now?: () => Date;
}

async function loadFlowSettings(client: Db) {
  const { data } = await client.from("app_settings").select("value").eq("key", "licence_flow").maybeSingle();
  return { settings: readLicenceFlowSettings(data?.value), mapping: readCratioMapping(data?.value?.cratio) };
}

async function postToCratio(deps: ActionDeps, payload: Record<string, string>): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  const url = deps.env("CRATIO_WEBHOOK_URL") || deps.env("CRATIO_DP_WEBHOOK_URL");
  if (!url) return { ok: false, status: 0, body: "", error: "cratio webhook not configured" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await deps.fetchFn(url, { method: "POST", headers: cratioHeaders(url, deps.env), body: JSON.stringify(payload), signal: controller.signal });
    clearTimeout(timer);
    const body = (await res.text().catch(() => "")).slice(0, 1000);
    const ok = res.status >= 200 && res.status < 300;
    return { ok, status: res.status, body, error: ok ? undefined : `cratio http ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, body: "", error: e instanceof Error ? e.message : String(e) };
  }
}

import { hasFunnelRestCredentials } from "./cratioFunnelRest.ts";
import { sendReadyDrafts } from "./cratioSender.ts";
import { findFunnelPurchase } from "./funnelPurchase.ts";
import { draftOwnsLeadFor } from "./leadOwnership.ts";
import { cratioHeaders } from "./cratioWebhook.ts";
import { buildDraft } from "./leadDraft.ts";
import { pinFields } from "./cratioPickup.ts";
import { loadSources, loadSchedule } from "./leadDraftStore.ts";
import { licenceServiceForCodes } from "./cratioServiceType.ts";
import { purchasedRtoCodes } from "./llServices.ts";

const hasPurchased4wLicenceHelp = (booking: { rto_lines?: unknown }) =>
  licenceServiceForCodes(purchasedRtoCodes(booking.rto_lines) ?? []) !== null;
import { buildLeadFromRules, stageFor } from "./leadMapping.ts";

export const bookingKey = (bookingId: string, kind: string) => `booking:${bookingId}:${kind}`;
export const shortageKey = (shortageId: string, kind: string) => `shortage:${shortageId}:${kind}`;

/** Does the draft sender own the Cratio lead of this booking's customer? (a 4W DL / LL holder in its scope) */
export async function draftOwnsBooking(client: Db, bookingId: string): Promise<boolean> {
  const { data: b } = await client.from("booking").select("licence_type, learner_id").eq("id", bookingId).maybeSingle();
  // 4W DL / LL holder, or a customer with no 4W licence (the no-licence flow is delivered by the draft too)
  const licence = b?.licence_type === "DL" ? "dl" : b?.licence_type === "LL" ? "ll" : "none";
  if (!licence || !b?.learner_id) return false;
  const { data: l } = await client.from("Learner").select("phone").eq("id", b.learner_id).maybeSingle();
  return draftOwnsLeadFor(client, licence, String(l?.phone ?? ""));
}

/** Outcome A: a confirmed (paid) booking -> the Cratio lead (Closed Won) and the sales-call task. Safe to call again. */
export async function enqueueAfterBookingPaid(client: Db, bookingId: string): Promise<string[]> {
  const { data: b } = await client.from("booking").select("id, licence_type, qualification, rto_lines").eq("id", bookingId).maybeSingle();
  if (!b) return [];
  const needsSalesCall = isLicenceType(b.licence_type) || isOwnLl(b);
  if (!needsSalesCall && !hasPurchased4wLicenceHelp(b)) return [];
  const keys = [bookingKey(bookingId, "cratio_lead"), bookingKey(bookingId, "sales_task")];
  // ONE lead system: for a 4W DL / LL holder in the draft sender's scope the lead is the draft's (see cratioSender.ts), so this
  // separate "Closed Won" lead is not made. The sales-call task is unaffected.
  if (!(await draftOwnsBooking(client, bookingId))) await enqueue(client, { kind: "cratio_lead", dedupeKey: keys[0], bookingId });
  if (needsSalesCall) await enqueue(client, { kind: "sales_task", dedupeKey: keys[1], bookingId });
  return keys;
}

/** Outcome B: a paid token request -> the sales-call task (its Cratio lead is sent by the token flow itself). */
export async function enqueueAfterTokenPaid(client: Db, shortageId: string): Promise<string[]> {
  const { data: s } = await client.from("funnel_instructor_shortages").select("id, licence_type").eq("id", shortageId).maybeSingle();
  if (!s || !isLicenceType(s.licence_type)) return [];
  const key = shortageKey(shortageId, "sales_task");
  await enqueue(client, { kind: "sales_task", dedupeKey: key, shortageId });
  return [key];
}

export function buildHandlers(deps: ActionDeps): OutboxHandlers {
  const { client } = deps;
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();

  const salesTask = async (row: OutboxRow): Promise<HandlerResult> => {
    const { settings } = await loadFlowSettings(client);
    let licence: LicenceType | null = null;
    let ownLl = false;
    let outcome: "A" | "B";
    let leadId: string | null = null;
    if (row.booking_id) {
      const { data: b } = await client.from("booking").select("licence_type, learner_id, qualification").eq("id", row.booking_id).maybeSingle();
      licence = isLicenceType(b?.licence_type) ? b.licence_type : null;
      ownLl = !licence && isOwnLl(b);
      outcome = "A";
      if (b?.learner_id) {
        const { data: l } = await client.from("Learner").select("phone").eq("id", b.learner_id).maybeSingle();
        const p = String(l?.phone ?? "").replace(/\D/g, "").slice(-10);
        if (p) {
          const { data: lead } = await client.from("funnel_leads").select("id").eq("phone_normalized", p).limit(1).maybeSingle();
          leadId = lead?.id ?? null;
        }
      }
    } else {
      const { data: s } = await client.from("funnel_instructor_shortages").select("licence_type, lead_id").eq("id", row.shortage_id).maybeSingle();
      licence = isLicenceType(s?.licence_type) ? s.licence_type : null;
      outcome = "B";
      leadId = s?.lead_id ?? null;
    }
    if (!licence && !ownLl) return { ok: false, error: "licence type missing" };
    const { error } = await client.from("funnel_sales_tasks").upsert(
      { dedupe_key: row.dedupe_key, lead_id: leadId, booking_id: row.booking_id, shortage_id: row.shortage_id, licence_type: licence, outcome, note: ownLl ? settings.ownLlNote : salesNoteFor(licence as LicenceType, settings), updated_at: nowIso() },
      { onConflict: "dedupe_key", ignoreDuplicates: true },
    );
    return error ? { ok: false, error: error.message } : { ok: true };
  };

  const cratioLead = async (row: OutboxRow): Promise<HandlerResult> => {
    if (hasFunnelRestCredentials(deps.env)) return { ok: true, result: { skipped: "Cratio REST draft delivery" } };
    // queued before the draft sender took this customer over: nothing to send any more (one lead system)
    if (row.booking_id && (await draftOwnsBooking(client, row.booking_id))) return { ok: true, result: { skipped: "the draft sender owns this lead" } };
    const { settings, mapping } = await loadFlowSettings(client);
    const { data: b } = await client.from("booking").select("*").eq("id", row.booking_id).maybeSingle();
    if (!b) return { ok: false, error: "booking not found" };
    if (b.status !== "confirmed" && b.status !== "payment_completed") return { ok: false, error: `booking not paid (${b.status})` };
    const ownLl = !isLicenceType(b.licence_type) && isOwnLl(b);
    const licenceHelp = hasPurchased4wLicenceHelp(b);
    if (!isLicenceType(b.licence_type) && !ownLl && !licenceHelp) return { ok: false, error: "licence type missing" };
    const { data: l } = await client.from("Learner").select("name, email, phone").eq("id", b.learner_id).maybeSingle();
    const phone10 = String(l?.phone ?? "").replace(/\D/g, "").slice(-10);
    if (!phone10) return { ok: false, error: "learner phone missing" };
    const purchase = await findFunnelPurchase(client, phone10);
    if (purchase && (purchase.stage !== "booking_paid" || purchase.id !== row.booking_id)) return { ok: true, result: { skipped: "first payment locked the lead stage" } };
    const { data: lead, error: leadError } = await client.from("funnel_leads").select("*").eq("phone_normalized", phone10).limit(1).maybeSingle();
    if (leadError) return { ok: false, error: leadError.message };
    // This outbox route still runs for phones outside the draft sender's rollout scope.
    // Use the same payload builder for a linked funnel booking, rather than a second CRM schema.
    if (lead?.created_at) {
      const draft = buildDraft(await loadSources(client, lead));
      if (draft.payment.bookingId === row.booking_id && draft.payment.status === "paid") {
        draft.email ||= String(l?.email ?? "");
        draft.name ||= String(l?.name ?? "");
        const reason = "booking_paid";
        const payload = buildLeadFromRules(draft, reason, { stage: stageFor({}, null, draft, reason), nowIso: nowIso() });
        const r = await postToCratio(deps, payload);
        return r.ok ? { ok: true, result: { status: r.status, body: r.body } } : { ok: false, error: r.error };
      }
    }
    if (!isLicenceType(b.licence_type) && !ownLl && licenceHelp) {
      return { ok: false, error: "Missing linked funnel draft for paid licence service" };
    }
    const { data: course } = b.course_id ? await client.from("Courses").select("name, price, total_lessons").eq("id", b.course_id).maybeSingle() : { data: null };
    const paid = Number(b.total_amount ?? b.base_amount ?? 0);
    const note = ownLl ? settings.ownLlNote : salesNoteFor(b.licence_type, settings);
    const payload = buildFunnelLead(
      {
        name: String(l?.name ?? ""),
        email: String(l?.email ?? ""),
        phone10,
        stage: "CLOSED_WON",
        licenceType: ownLl ? "OWN_LL" : b.licence_type,
        salesNote: note,
        additionalNote: ownLl ? `Website funnel booking paid in full (Rs ${Math.round(paid)}). Brings own Learner's Licence. ${note}` : `Website funnel booking paid in full (Rs ${Math.round(paid)}). Classes scheduled. ${note}`,
        locationLabel: String(b.location_name ?? b.area_name ?? ""),
        course: course ? { name: String(course.name), price: course.price == null ? null : Number(course.price), totalLessons: course.total_lessons ?? null } : null,
        amountPaid: paid,
        paymentId: String(b.gateway_reference ?? b.id),
        leadDateIso: nowIso(),
        attribution: { utmSource: lead?.utm_source, utmMedium: lead?.utm_medium, utmCampaign: lead?.utm_campaign },
      },
      mapping,
    );
    const lessons = await loadSchedule(client, [String(row.booking_id)]);
    const assigned = lessons.filter((l) => l.booking_id === row.booking_id && l.instructor_name &&
      ["pending_payment", "tentative", "booked"].includes(String(l.status).toLowerCase()))
      .sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time))[0];
    Object.assign(payload, pinFields(b));
    if (assigned?.instructor_name) payload.instructorName = assigned.instructor_name.trim();
    const r = await postToCratio(deps, payload);
    return r.ok ? { ok: true, result: { status: r.status, body: r.body } } : { ok: false, error: r.error };
  };

  return { sales_task: salesTask, cratio_lead: cratioLead };
}

/** Enqueue + run right away; whatever fails stays queued for the retry job. Never throws. */
/**
 * The Cratio anchors of the branches that have no LL/DL class lead of their own (the LL/DL class branches keep the
 * outbox items above). Placeholders only: nothing is sent to Cratio, see cratioAnchors.ts.
 */
async function runBookingAnchors(client: Db, bookingId: string): Promise<void> {
  const { data: b } = await client.from("booking").select("id, licence_type, service_requirement, two_wheeler_answer, qualification").eq("id", bookingId).maybeSingle();
  if (!b) return;
  if (isOwnLl(b)) return; // "Bring my own LL" has its own real lead (cratio_lead below), not a placeholder
  const ctx = { bookingId, licenceType: b.licence_type ?? null, twoWheelerAnswer: b.two_wheeler_answer ?? null };
  if (b.service_requirement === "RTO_ONLY") {
    // CRATIO-ANCHOR RTO_ONLY_FULL_PAYMENT
    await runAnchor(() => cratioRtoOnlyFullPaymentLead(ctx));
  } else if (b.service_requirement === "CLASSES_AND_RTO" && !isLicenceType(b.licence_type)) {
    // CRATIO-ANCHOR RTO_AND_CLASS_FULL_PAYMENT
    await runAnchor(() => cratioRtoAndClassFullPaymentLead(ctx));
  } else if (b.licence_type === "DL") {
    // CRATIO-ANCHOR DL_HOLDER_SALES_FOLLOW_UP
    await runAnchor(() => cratioDlHolderSalesFollowUp(ctx));
  }
}

export async function runAfterBookingPaid(deps: ActionDeps, bookingId: string): Promise<void> {
  await runBookingAnchors(deps.client, bookingId).catch(() => {});
  try {
    const keys = await enqueueAfterBookingPaid(deps.client, bookingId);
    if (keys.length) await processOutbox(deps.client, buildHandlers(deps), { onlyDedupeKeys: keys, now: deps.now?.() });
  } catch (e) {
    console.error("licence: after-payment actions failed (queued for retry)", bookingId, e instanceof Error ? e.message : e);
  }
  // Cratio lead draft (shadow mode): refresh it now that the booking is paid. Best-effort, can never affect the payment.
  await syncDraftAfterBooking(deps.client, bookingId, deps.now);
}
/** Try the existing queued draft immediately, without creating a separate lead.
 * Cron still handles it if this background attempt cannot run or should retry.
 */
export async function deliverConfirmedBookingDraft(deps: ActionDeps, bookingId: string): Promise<void> {
  try {
    const { data: booking, error } = await deps.client.from("booking").select("learner_id, status").eq("id", bookingId).maybeSingle();
    if (error) throw error;
    if (!booking || booking.status !== "confirmed") return;
    const { data: learner, error: learnerError } = await deps.client.from("Learner").select("phone").eq("id", booking.learner_id).maybeSingle();
    if (learnerError) throw learnerError;
    const phone10 = String(learner?.phone ?? "").replace(/\D/g, "").slice(-10);
    if (!/^\d{10}$/.test(phone10)) return;
    await sendReadyDrafts({
      ...deps,
      paidBooking: { phone10, bookingId },
      restOnly: hasFunnelRestCredentials(deps.env),
    });
  } catch (e) {
    console.error("licence: immediate Cratio delivery failed; cron will handle the draft", e instanceof Error ? e.message : String(e));
  }
}

export async function runAfterTokenPaid(deps: ActionDeps, shortageId: string): Promise<void> {
  try {
    const { data: s } = await deps.client.from("funnel_instructor_shortages").select("service, licence_type").eq("id", shortageId).maybeSingle();
    if (s?.service === "CLASSES_AND_RTO" && !isLicenceType(s.licence_type)) {
      // CRATIO-ANCHOR RTO_AND_CLASS_DP_PAID (provisional "DP paid - LL/DL - add services")
      await runAnchor(() => cratioRtoAndClassDpPaidLeads({ shortageId }));
    }
  } catch (_e) { /* an anchor can never affect a payment */ }
  try {
    const keys = await enqueueAfterTokenPaid(deps.client, shortageId);
    if (keys.length) await processOutbox(deps.client, buildHandlers(deps), { onlyDedupeKeys: keys, now: deps.now?.() });
  } catch (e) {
    console.error("licence: token actions failed (queued for retry)", shortageId, e instanceof Error ? e.message : e);
  }
  await syncDraftAfterShortage(deps.client, shortageId, deps.now);
}
