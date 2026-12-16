// The Cratio SENDER for the funnel's lead drafts (see leadDraft.ts / leadDraftStore.ts, which stay network-free).
//
// What it does: takes drafts the sync has marked `ready` (the journey ended) and creates ONE lead in Cratio for each, through
// the same webhook the funnel already uses (flat JSON, keys from dpFlow.DEFAULT_CRATIO_KEYS; the CRM maps them to its fields).
//
// Scope today (the first two cases): customers who hold a 4W DL ("Yes, I have DL for 4W") or a 4W LL ("LL for 4W"). The lead is
// for Sales' ADDITIONAL services (2W RTO), so it carries the "add services" marker the sales team's filter selects on.
//
// Safety, in the order it matters:
//   * Off unless app_settings.cratio_lead_sync.send.enabled is true; `dry_run` builds and logs but posts nothing.
//   * Only the licence cases in send.cases, and only phone numbers starting with one of send.phone_prefixes: an EMPTY list
//     sends nobody. That is how the test phase stays away from real customers.
//   * It never touches the existing Closed Won / DP Paid leads (outbox, dpHandler) or any other Cratio path.
//   * One lead per phone number: a row is CLAIMED (ready -> sending) with a conditional update before anything is posted, so
//     two runs cannot both send it. A clear failure (HTTP error) is retried a few times with a delay; an UNCLEAR one (the
//     request may have reached the CRM: timeout, dropped connection) is parked as `unclear` and never re-sent by itself.
//   * A journey that changes after the lead was sent is NOT re-sent (the webhook can only create): it is noted in the history.
//
// Pure of Deno: the database client, the environment and fetch are injected.

import { createFunnelRestClient, funnelRestRecord } from "./cratioFunnelRest.ts";
import { cratioHeaders } from "./cratioWebhook.ts";
import { stableHash, type Draft, type EndReason, type SendSettings } from "./leadDraft.ts";
import { buildLeadFromRules, stageFor } from "./leadMapping.ts";
import { loadSettings, syncDraftForPhone } from "./leadDraftStore.ts";
import { findFunnelPurchase, isPaymentStage } from "./funnelPurchase.ts";
import { inSendScope } from "./leadOwnership.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export const DEFAULT_WEBHOOK_ENV = "CRATIO_WEBHOOK_URL";
const FALLBACK_WEBHOOK_ENV = "CRATIO_DP_WEBHOOK_URL";
const HISTORY_CAP = 20;
/** Minutes to wait before retrying after n clear failures. */
export const RETRY_MINUTES = [5, 15, 60, 180];
/** A row left in `sending` longer than this was interrupted: it is parked as `unclear` (we cannot know whether it went). */
export const STUCK_SENDING_MS = 10 * 60_000;

export function isSendEligible(draft: Draft, send: SendSettings): boolean {
  // Every kind of customer is delivered (4W DL, 4W LL AND no licence): the Callback / Closed Won / DP Paid - LL/DL stages of the
  // no-licence flow need this route too, so its older separate leads stand down (draftOwnsBooking).
  const segment = draft.journey.segment ?? draft.journey.licence4W;
  return draft.funnel && inSendScope(send, segment, draft.phone10);
}

export { followUpFor } from "./leadMapping.ts";

/**
 * The flat webhook payload, from the draft by the mapping rules (leadMapping.ts). `stage` is the Cratio stage for this end
 * reason (the settings' stage per reason, else the single `send.stage`).
 */
export function buildWebhookLead(draft: Draft, reason: EndReason, send: SendSettings, nowIso: string, stage?: string, previousReason?: string | null): Record<string, string> {
  return buildLeadFromRules(draft, reason, { stage: stage ?? send.stage ?? "", nowIso, overrides: send.mapping, previousReason });
}

export interface SenderDeps {
  client: Db;
  env: (name: string) => string | undefined;
  fetchFn: typeof fetch;
  now?: () => Date;
  /** Receives one line per step (the function prints it as JSON in the logs). */
  log?: (event: string, data: Record<string, unknown>) => void;
  limit?: number;
  restOnly?: boolean;
  /** Internal, exact-phone delivery for a server-verified terminal callback. */
  callbackPhone?: string;
  /** Internal fast path after a server-confirmed booking, still subject to sender settings. */
  paidBooking?: { phone10: string; bookingId: string };
}

export interface SendSummary {
  enabled: boolean;
  dryRun: boolean;
  looked: number;
  sent: number;
  failed: number;
  unclear: number;
  dryRuns: number;
  skipped: number;
  reset: number;
}

interface PostResult {
  kind: "ok" | "http_error" | "unclear";
  status: number;
  body: string;
  error?: string;
}

async function post(deps: SenderDeps, url: string, payload: Record<string, string>): Promise<PostResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await deps.fetchFn(url, { method: "POST", headers: cratioHeaders(url, deps.env), body: JSON.stringify(payload), signal: controller.signal });
    const body = (await res.text().catch(() => "")).slice(0, 600);
    if (res.status >= 200 && res.status < 300) return { kind: "ok", status: res.status, body };
    // a 4xx/5xx answer: the CRM said no (a 5xx might still have created it, but that is the rarer case; see attempts cap)
    return { kind: res.status >= 500 ? "unclear" : "http_error", status: res.status, body, error: `http ${res.status}` };
  } catch (e) {
    // no answer at all (timeout, dropped connection): the request may or may not have reached the CRM
    return { kind: "unclear", status: 0, body: "", error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** The CRM's id for the lead, when its reply carries one. */
export function crmIdFrom(body: string): string | null {
  try {
    const j = JSON.parse(body);
    const pick = (o: unknown): string | null => {
      if (!o || typeof o !== "object") return null;
      const r = o as Record<string, unknown>;
      for (const k of ["id", "leadId", "lead_id", "formId", "form_id", "Form ID", "recordId"]) if (typeof r[k] === "string" || typeof r[k] === "number") return String(r[k]);
      return pick(r.data) ?? pick(r.result) ?? pick(r.lead);
    };
    return pick(j);
  } catch {
    return null;
  }
}

const trimHistory = (h: unknown, entry: Record<string, unknown>) => [...(Array.isArray(h) ? h : []), entry].slice(-HISTORY_CAP);

export async function sendReadyDrafts(deps: SenderDeps): Promise<SendSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const log = deps.log ?? (() => {});
  const settings = await loadSettings(deps.client);
  const send = settings.send;
  const summary: SendSummary = { enabled: send.enabled, dryRun: send.dryRun, looked: 0, sent: 0, failed: 0, unclear: 0, dryRuns: 0, skipped: 0, reset: 0 };
  const callbackPhone = deps.callbackPhone;
  const paidBooking = deps.paidBooking;
  if (!send.enabled && !callbackPhone) return summary;

  const client = deps.client;
  // a row stuck in `sending` was interrupted: we cannot know whether it went, so it is parked for a human
  const stuckBefore = new Date(now.getTime() - STUCK_SENDING_MS).toISOString();
  const { data: stuck } = callbackPhone || paidBooking ? { data: [] } : await client.from("funnel_lead_drafts")
    .select("phone10, history, updated_at").eq("state", "sending").lt("updated_at", stuckBefore).limit(20);
  for (const r of (stuck ?? []) as Array<{ phone10: string; history: unknown }>) {
    await client.from("funnel_lead_drafts").update({ state: "unclear", last_error: "interrupted while sending", history: trimHistory(r.history, { at: nowIso, state: "unclear", note: "interrupted while sending" }), updated_at: nowIso }).eq("phone10", r.phone10).eq("state", "sending");
    log("unclear", { phone10: r.phone10, why: "interrupted while sending" });
    summary.unclear++;
  }

  // Only the numbers the sender may send are even read (every abandoned visitor stays `ready` as a draft, and thousands of those
  // must never crowd out the few that are in scope). The code check below stays as the second lock.
  let readQuery = client.from("funnel_lead_drafts").select("*").in("state", ["ready", "failed"]);
  if (callbackPhone) readQuery = readQuery.eq("phone10", callbackPhone).eq("end_reason", "callback_requested");
  else if (paidBooking) readQuery = readQuery.eq("phone10", paidBooking.phone10).eq("end_reason", "booking_paid");
  else if (!send.allPhones && send.phonePrefixes.length > 0 && typeof readQuery.or === "function") readQuery = readQuery.or(send.phonePrefixes.map((p) => `phone10.like.${p}*`).join(","));
  const { data: rows, error } = await readQuery.limit(deps.restOnly ? Math.min(deps.limit ?? 16, 16) : deps.limit ?? 50);
  if (error) throw error;
  const restBase = deps.env("CRATIO_REST_BASE_URL");
  const restKey = deps.env("CRATIO_REST_API_KEY");
  const rest = deps.restOnly && restBase && restKey && !send.dryRun ? createFunnelRestClient(restBase, restKey, deps.fetchFn) : null;
  const restFields = deps.restOnly ? JSON.parse(deps.env("CRATIO_FUNNEL_FIELDS") || "{}") as Record<string, string> : {};
  const urlName = send.webhookEnv ?? DEFAULT_WEBHOOK_ENV;
  const url = deps.env(urlName) || (send.webhookEnv ? undefined : deps.env(FALLBACK_WEBHOOK_ENV));

  for (const row of (rows ?? []) as Array<Record<string, unknown>>) {
    summary.looked++;
    const draft = row.draft as Draft;
    const reason = row.end_reason as EndReason | null;
    const phone10 = String(row.phone10);
    // Once a Form ID exists, updates require the REST route. A webhook would
    // create a second lead if REST credentials were temporarily unavailable.
    if (row.cratio_form_id && !deps.restOnly) {
      summary.skipped++;
      continue;
    }
    if (!draft || !reason || !(callbackPhone ? phone10 === callbackPhone && reason === "callback_requested" && draft.callback.requested : deps.restOnly ? draft.funnel && inSendScope(send, draft.journey.segment ?? draft.journey.licence4W, phone10) : isSendEligible(draft, send))) {
      summary.skipped++;
      continue;
    }
    if (paidBooking && (phone10 !== paidBooking.phone10 || reason !== "booking_paid" || draft.payment.status !== "paid" || draft.payment.bookingId !== paidBooking.bookingId)) {
      summary.skipped++;
      continue;
    }
    if (!isPaymentStage(reason) && await findFunnelPurchase(client, phone10)) {
      await syncDraftForPhone(client, phone10, deps.now);
      summary.skipped++;
      continue;
    }
    const attempts = Number(row.attempts ?? 0);
    if (row.state === "failed") {
      if (attempts >= send.maxAttempts) {
        summary.skipped++;
        continue;
      }
      const wait = RETRY_MINUTES[Math.min(Math.max(attempts - 1, 0), RETRY_MINUTES.length - 1)] * 60_000;
      if (now.getTime() - Date.parse(String(row.updated_at)) < wait) {
        summary.skipped++;
        continue;
      }
    }
    // an UPDATE lead: the customer was already sent at an earlier step (state is "ready" again because the journey moved on)
    const history = Array.isArray(row.history) ? row.history : [];
    const sentBefore = [...history].reverse().find((e: { state?: string }) => e?.state === "sent") as { reason?: string } | undefined;
    const mayAlreadyExist = Boolean(row.cratio_form_id || sentBefore || history.some((e: { state?: string }) => e?.state === "unclear"));
    // The webhook can only create. Park later outcomes rather than creating a
    // second lead or retrying an ambiguous previous delivery. REST can match
    // the existing lead, but must not create one after an earlier attempt.
    if (mayAlreadyExist && !deps.restOnly && !send.dryRun && !send.webhookUpdatesExisting) {
      const note = "Earlier Cratio delivery exists or is ambiguous; in-place update required";
      let park = client.from("funnel_lead_drafts").update({
        state: "unclear", last_error: note, updated_at: nowIso,
        history: trimHistory(history, { at: nowIso, state: "unclear", reason, note }),
      }).eq("phone10", phone10).eq("state", String(row.state)).eq("end_reason", reason);
      if (row.updated_at) park = park.eq("updated_at", row.updated_at);
      const { data: parked, error: parkError } = await park.select("phone10");
      if (parkError) throw parkError;
      if (parked?.length) summary.unclear++;
      continue;
    }
    let payload: ReturnType<typeof buildWebhookLead>;
    let restRecord: ReturnType<typeof funnelRestRecord> | null;
    try {
      const stage = stageFor(settings.stages, callbackPhone ? null : send.stage, draft, reason);
      payload = buildWebhookLead(draft, reason, send, nowIso, stage, sentBefore?.reason ?? null);
      if (callbackPhone) {
        payload.leadStage = stage;
        payload.leadSource = "Website - Customer Web Funnel";
        payload.source = payload.leadSource;
      }
      restRecord = deps.restOnly ? funnelRestRecord(draft, reason, restFields) : null;
    } catch (error) {
      const note = "Invalid Cratio draft; rebuild before retrying";
      log("draft_error", { reason, schemaVersion: row.schema_version, error: error instanceof Error ? error.message : String(error) });
      let park = client.from("funnel_lead_drafts").update({
        state: "unclear", last_error: note, updated_at: nowIso,
        history: trimHistory(history, { at: nowIso, state: "unclear", reason, note }),
      }).eq("phone10", phone10).eq("state", String(row.state)).eq("end_reason", reason);
      if (row.updated_at) park = park.eq("updated_at", row.updated_at);
      const { data: parked, error: parkError } = await park.select("phone10");
      if (parkError) throw parkError;
      if (parked?.length) summary.unclear++;
      continue;
    }
    const hash = stableHash({ reason, payload: restRecord ?? { ...payload, leadDate: "" } });
    if (!deps.restOnly) log("payload", { phone10, reason, stage: send.stage, payload });

    if (send.dryRun) {
      // build and show, send nothing. The record goes into the history only (the draft sync owns `payload` while the draft
      // is still `ready`), and the fingerprint keeps the same record from being added every sweep.
      const lastDry = [...(Array.isArray(row.history) ? row.history : [])].reverse().find((e: { state?: string }) => e?.state === "dry_run") as { hash?: string } | undefined;
      if (lastDry?.hash !== hash) {
        await client.from("funnel_lead_drafts").update({ history: trimHistory(row.history, { at: nowIso, state: "dry_run", reason, hash, record: restRecord ?? payload }), updated_at: nowIso }).eq("phone10", phone10).eq("state", String(row.state));
        summary.dryRuns++;
      }
      continue;
    }
    if (deps.restOnly ? !rest : !url) {
      log("not_sent", { phone10, why: deps.restOnly ? "Cratio REST credentials are not configured" : `${urlName} is not configured` });
      summary.skipped++;
      continue;
    }

    // claim: only one runner may send this lead
    let claim = client.from("funnel_lead_drafts").update({ state: "sending", attempts: attempts + 1, updated_at: nowIso }).eq("phone10", phone10).eq("state", String(row.state)).eq("end_reason", reason);
    if (row.updated_at) claim = claim.eq("updated_at", row.updated_at);
    const { data: claimed } = await claim.select("phone10");
    if (!claimed || claimed.length === 0) {
      summary.skipped++;
      continue;
    }
    if (!isPaymentStage(reason) && await findFunnelPurchase(client, phone10)) {
      await client.from("funnel_lead_drafts").update({ state: row.state, attempts }).eq("phone10", phone10).eq("state", "sending").eq("updated_at", nowIso);
      await syncDraftForPhone(client, phone10, deps.now);
      summary.skipped++;
      continue;
    }
    log("sending", { phone10, reason, attempt: attempts + 1 });
    const r = rest && restRecord ? await rest(restRecord, row.cratio_form_id ? String(row.cratio_form_id) : null, !mayAlreadyExist) : await post(deps, url!, payload);
    const after = new Date((deps.now ?? (() => new Date()))()).toISOString();
    const base = { payload: { reason, record: restRecord ?? payload }, payload_hash: hash, updated_at: after };
    if (r.kind === "ok") {
      const id = crmIdFrom(r.body);
      await client.from("funnel_lead_drafts").update({ ...base, state: "sent", last_error: null, cratio_form_id: id, history: trimHistory(row.history, { at: after, state: "sent", reason, http: r.status, reply: r.body.slice(0, 200) }) }).eq("phone10", phone10);
      log("sent", { phone10, reason, http: r.status, crm_id: id, reply: r.body.slice(0, 200) });
      summary.sent++;
    } else if (r.kind === "http_error") {
      await client.from("funnel_lead_drafts").update({ ...base, state: "failed", last_error: r.error ?? "failed", history: trimHistory(row.history, { at: after, state: "failed", reason, http: r.status, reply: r.body.slice(0, 200) }) }).eq("phone10", phone10);
      log("failed", { phone10, reason, http: r.status, reply: r.body.slice(0, 200) });
      summary.failed++;
    } else {
      await client.from("funnel_lead_drafts").update({ ...base, state: "unclear", ...(rest && crmIdFrom(r.body) ? { cratio_form_id: crmIdFrom(r.body) } : {}), last_error: r.error ?? "no answer", history: trimHistory(row.history, { at: after, state: "unclear", reason, http: r.status, note: r.error }) }).eq("phone10", phone10);
      log("unclear", { phone10, reason, error: r.error, http: r.status });
      summary.unclear++;
    }
    if (!isPaymentStage(reason) && await findFunnelPurchase(client, phone10)) await syncDraftForPhone(client, phone10, deps.now);
  }
  return summary;
}
