// The Cratio sender for the first two cases (4W DL / 4W LL holders): who it may send, what it sends, and that it can never send
// twice, never send a real customer during the test phase, and never touch anything unless it is switched on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildDraft, readSyncSettings, readSendSettings, decide } from "../_shared/leadDraft.ts";
import { buildWebhookLead, crmIdFrom, followUpFor, isSendEligible, sendReadyDrafts, RETRY_MINUTES, STUCK_SENDING_MS } from "../_shared/cratioSender.ts";

const T0 = new Date("2026-12-07T10:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const iso = (min) => at(min).toISOString();

const SEND = { enabled: true, cases: ["dl", "ll"], phone_prefixes: ["9000000"], stage: "test-add" };
const SETTINGS = { mode: "shadow", wait_minutes: 60, enabled_from: iso(-5000), send: SEND };

const lead = (o = {}) => ({ id: "lead1", name: "Asha Testing", email: "a@b.co", phone10: "9000000001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), utm_source: "google", utm_medium: "cpc", utm_campaign: "winter", gclid: "G1", ...o });
const page = (key, min) => ({ event_name: "page_viewed", occurred_at: iso(min), properties: { page_key: key } });
const PAID = { id: "b1", status: "confirmed", course_id: "c1", course_name: "Mini Course - Flyover", total_amount: "2000", installment_mode: "full", installment1_amount: "2000", qualification: { licences: { "4W": { status: "dl" } } }, location_name: "HSR Layout", learner_preferences: { startDate: "2026-12-15", flexible: true, cells: [] } };
const src = (o = {}) => ({ lead: lead(), events: [{ event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_dl" } }, page(`booking_schedule`, 3)], bookings: [], shortages: [], callbacks: [], ...o });
const draftFor = (o) => {
  const s = src(o);
  const d = buildDraft(s);
  return { d, decision: decide(s, d, readSyncSettings(SETTINGS), at(200)) };
};

// ───────── who may be sent ─────────
test("eligibility: a DL or LL holder, a listed phone prefix, the switch on; nobody else", () => {
  const send = readSendSettings(SEND);
  const dl = draftFor({}).d;
  assert.equal(isSendEligible(dl, send), true);
  const ll = draftFor({ events: [{ event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_ll" } }, page("booking_schedule", 3)] }).d;
  assert.equal(ll.journey.licence4W, "ll");
  assert.equal(isSendEligible(ll, send), true);
  const none = draftFor({ events: [{ event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_none" } }, page("booking_schedule", 3)] }).d;
  assert.equal(isSendEligible(none, readSendSettings({ ...SEND, cases: ["none"] })), true, "no-licence leads (Callback / Closed Won / DP Paid - LL/DL) are delivered by the draft sender too, when that case is listed");
  assert.equal(isSendEligible(none, readSendSettings({ ...SEND, cases: ["dl", "ll"] })), false, "...and not when the no-licence case is not listed");
  assert.equal(isSendEligible(dl, readSendSettings({ ...SEND, enabled: false })), false, "switched off");
  assert.equal(isSendEligible(dl, readSendSettings({ ...SEND, cases: ["ll"] })), false, "case not listed");
  assert.equal(isSendEligible(dl, readSendSettings({ ...SEND, phone_prefixes: [] })), false, "an empty prefix list sends nobody");
  assert.equal(isSendEligible(dl, readSendSettings({ ...SEND, phone_prefixes: ["9812"] })), false, "a real customer's number is not on the list");
  const notFunnel = { ...dl, funnel: false };
  assert.equal(isSendEligible(notFunnel, send), false);
});

test("settings: off by default; junk is dropped; the stage is whatever Sales/we set", () => {
  assert.deepEqual(readSendSettings(undefined), { enabled: false, dryRun: false, cases: [], phonePrefixes: [], allPhones: false, stage: null, webhookEnv: null, maxAttempts: 4, mapping: {}, upgradeResend: true, webhookUpdatesExisting: false });
  const s = readSendSettings({ enabled: true, dry_run: true, cases: ["dl", "xx", "dl"], phone_prefixes: ["9000000", "ab", 5, "12"], stage: " test-add ", webhook_env: "lower", max_attempts: 99 });
  assert.deepEqual([s.enabled, s.dryRun, s.cases, s.phonePrefixes, s.stage, s.webhookEnv, s.maxAttempts], [true, true, ["dl"], ["9000000"], "test-add", null, 4]);
  assert.equal(readSyncSettings(SETTINGS).send.stage, "test-add");
});

// ───────── what is sent ─────────
test("payload for a paid DL holder: the existing webhook keys, stage test-add, the add-services marker, every value real", () => {
  const { d } = draftFor({ bookings: [PAID], lessons: [{ booking_id: "b1", date: "2026-12-15", start_time: "09:00:00", status: "tentative" }] });
  const p = buildWebhookLead(d, "booking_paid", readSendSettings(SEND), iso(10));
  assert.equal(p.name, "Asha Testing");
  assert.equal(p.phone, "+919000000001");
  assert.equal(p.email, "a@b.co");
  assert.equal(p.leadStage, "test-add");
  assert.equal(p.addServices, "Yes");
  assert.equal(p.fourWheelerDl, "yes");
  assert.equal(p.serviceInterest, "2W RTO services (additional)");
  assert.equal(p.adName, "Website Funnel - 2W RTO add-on (4W DL holder)");
  assert.equal(p.courseApplicable, "Mini course Flyover - No");
  assert.equal(p.amountPaid, "2000");
  assert.equal(p.paymentStatus, "Paid in full");
  assert.equal(p.locality, "HSR Layout");
  assert.match(p.additionalNotes, /Paid Rs 2000 in full/);
  assert.match(p.additionalNotes, /Proposed schedule: 1 classes from Tue, 15 Dec 2026 9:00 AM/);
  assert.match(p.nextFollowUpNotes, /Offer our additional 2W RTO services/);
  assert.match(p.nextFollowUpNotes, /4W driving licence \(DL\) holder/);
  assert.deepEqual([p.utm_source, p.utm_medium, p.utm_campaign, p.gclid], ["google", "cpc", "winter", "G1"]);
  assert.ok(Object.values(p).every((v) => typeof v === "string" && v !== ""), "no empty values are sent");
});

test("payload for an LL holder and for the other end reasons", () => {
  const llEvents = [{ event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_ll" } }, page("booking_schedule", 3)];
  const ll = buildDraft(src({ events: llEvents }));
  const p = buildWebhookLead(ll, "abandoned", readSendSettings(SEND), iso(10));
  assert.equal(p.fourWheelerDl, "no");
  assert.equal(p.adName, "Website Funnel - 2W RTO add-on (4W LL holder)");
  assert.equal(p.paymentStatus, "Not paid");
  assert.match(p.nextFollowUpNotes, /Did not finish booking/);
  assert.match(p.nextFollowUpNotes, /learner's licence \(LL\) holder/);
  assert.equal(p.locality, "Not given", "the webhook needs a locality, so an unknown place says so");
  const half = buildDraft(src({ bookings: [{ ...PAID, installment_mode: "first_half", installment1_amount: "1000" }] }));
  assert.equal(buildWebhookLead(half, "booking_paid", readSendSettings(SEND), iso(10)).paymentStatus, "Paid (first half)");
  assert.equal(buildWebhookLead(ll, "payment_failed", readSendSettings(SEND), iso(10)).paymentStatus, "Failed");
  for (const r of ["callback_requested", "no_slot", "expert_requested", "payment_failed", "thank_you", "abandoned"]) assert.match(followUpFor(ll, r), /2W RTO/, r);
});

test("the CRM's id is read from its reply when there is one", () => {
  assert.equal(crmIdFrom('{"id": 42}'), "42");
  assert.equal(crmIdFrom('{"data": {"leadId": "abc"}}'), "abc");
  assert.equal(crmIdFrom('{"status":"ok"}'), null);
  assert.equal(crmIdFrom("not json"), null);
});

// ───────── the run ─────────
function world(rows, settings = SETTINGS) {
  const tables = { Learner: [], funnel_instructor_shortages: [], funnel_priority_holds: [], app_settings: [{ key: "cratio_lead_sync", value: settings }], funnel_lead_drafts: rows.map((r) => ({ attempts: 0, history: [], payload: null, payload_hash: null, cratio_form_id: null, last_error: null, updated_at: iso(0), ...r })) };
  const builder = (table) => {
    const state = { filters: [], op: "select", patch: null, limit: null, wantRows: false };
    const run = () => {
      let list = tables[table].filter((r) => state.filters.every((f) => f(r)));
      if (state.limit) list = list.slice(0, state.limit);
      if (state.op === "update") {
        for (const r of list) Object.assign(r, state.patch);
        return { data: state.wantRows ? list.map((r) => ({ phone10: r.phone10 })) : null, error: null };
      }
      return { data: list.map((r) => JSON.parse(JSON.stringify(r))), error: null };
    };
    const api = {
      select() { if (state.op === "update") state.wantRows = true; return api; },
      update(patch) { state.op = "update"; state.patch = patch; return api; },
      eq(c, v) { state.filters.push((r) => r[c] === v); return api; },
      in(c, v) { state.filters.push((r) => v.includes(r[c])); return api; },
      lt(c, v) { state.filters.push((r) => String(r[c]) < v); return api; },
      or(expr) {
        const matches = expr.split(',').map(s => /^phone10\.like\.(\d+)\*$/.exec(s));
        state.filters.push(r => matches.some(m => m && String(r.phone10).startsWith(m[1])));
        return api;
      },
      limit(n) { state.limit = n; return api; },
      maybeSingle: async () => ({ data: run().data?.[0] ?? null, error: null }),
      then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
    };
    return api;
  };
  return { tables, client: { from: builder } };
}
const readyRow = (o = {}) => {
  const { d } = draftFor(o.sources ?? { bookings: [PAID] });
  return { phone10: d.phone10, draft: d, state: "ready", end_reason: o.reason ?? "booking_paid", ...o.row };
};
const fetchOk = (calls, status = 200, body = '{"id":"CR-1"}') => async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { status, text: async () => body }; };
const deps = (w, extra = {}) => ({ client: w.client, env: (n) => (n === "CRATIO_WEBHOOK_URL" ? "https://crm.example/hook" : undefined), now: () => at(60), ...extra });

test("an explicit callback sends only the single scoped draft as CALL BACK", async () => {
  const row = readyRow({ reason: "callback_requested", sources: { callbacks: [{ reason: "no_preferred_slot" }] } });
  const unrelated = { ...readyRow(), phone10: "9000000042" };
  const w = world([row, unrelated], { ...SETTINGS, send: { ...SEND, enabled: false } });
  const calls = [];
  const options = { ...deps(w), callbackPhone: row.phone10, fetchFn: fetchOk(calls) };
  assert.equal((await sendReadyDrafts(options)).sent, 1);
  assert.equal(calls[0].body.leadStage, "CALL BACK");
  assert.equal(calls[0].body.leadSource, "Website - Customer Web Funnel");
  assert.equal(w.tables.funnel_lead_drafts[1].state, "ready");
  assert.equal((await sendReadyDrafts(options)).sent, 0);
});

test("automatic paid-booking delivery uses the same claim and cannot send another booking or bypass sender settings", async () => {
  const row = readyRow();
  const unrelated = readyRow({ row: { phone10: "9000000042" } });
  unrelated.draft.phone10 = unrelated.phone10;
  const w = world([row, unrelated]);
  const calls = [];
  const options = { ...deps(w), fetchFn: fetchOk(calls), paidBooking: { phone10: row.phone10, bookingId: row.draft.payment.bookingId } };
  assert.equal((await sendReadyDrafts({ ...options, paidBooking: { ...options.paidBooking, bookingId: "different" } })).sent, 0);
  const results = await Promise.all([sendReadyDrafts(options), sendReadyDrafts(options)]);
  assert.equal(results[0].sent + results[1].sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(w.tables.funnel_lead_drafts[1].state, "ready");
  const off = world([row], { ...SETTINGS, send: { ...SEND, enabled: false } });
  assert.equal((await sendReadyDrafts({ ...options, client: off.client })).sent, 0);
  assert.equal(calls.length, 1);
});

test("legacy one-off fields do not block sending, and a malformed row cannot stop the batch", async () => {
  const legacy = readyRow();
  delete legacy.draft.signals;
  const phone = "9000000042";
  const malformed = readyRow({ row: { phone10: phone } });
  malformed.draft.phone10 = phone;
  delete malformed.draft.selections;
  const w = world([malformed, legacy], { ...SETTINGS, send: { ...SEND, all_phones: true } });
  const calls = [];
  const result = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls) });
  assert.equal(result.unclear, 1);
  assert.equal(result.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(w.tables.funnel_lead_drafts[0].attempts, 0);
});

test("all phones mode ignores a leftover rollout prefix at the query level", async () => {
  const w = world([readyRow()], { ...SETTINGS, send: { ...SEND, all_phones: true, phone_prefixes: ["1234567890"] } });
  const calls = [];
  const result = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls) });
  assert.equal(result.sent, 1);
  assert.equal(calls.length, 1);
});

test("a paid outcome after an earlier webhook outcome does not create a second lead", async () => {
  const row = readyRow({ row: { history: [{ state: "sent", reason: "abandoned", http: 200 }] } });
  const w = world([row]);
  const calls = [];
  const result = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls) });
  assert.equal(calls.length, 0);
  assert.equal(result.unclear, 1);
  assert.equal(w.tables.funnel_lead_drafts[0].state, "unclear");
  assert.match(w.tables.funnel_lead_drafts[0].last_error, /in-place update required/);
});

test("run: a ready DL draft is claimed, posted once, and marked sent with the CRM's reply", async () => {
  const w = world([readyRow()]);
  const calls = [];
  const logs = [];
  const s = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls), log: (e, d) => logs.push(e) });
  assert.deepEqual([s.sent, s.failed, s.unclear], [1, 0, 0]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://crm.example/hook");
  assert.equal(calls[0].body.leadStage, "test-add");
  const row = w.tables.funnel_lead_drafts[0];
  assert.deepEqual([row.state, row.attempts, row.cratio_form_id, row.last_error], ["sent", 1, "CR-1", null]);
  assert.equal(row.history.at(-1).state, "sent");
  assert.equal(row.payload.record.leadStage, "test-add");
  assert.deepEqual(logs, ["payload", "sending", "sent"]);
  // running again sends nothing: the lead already went
  const again = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls) });
  assert.equal(again.looked, 0);
  assert.equal(calls.length, 1, "one lead per phone number");
});

test("run: nothing is sent when the switch is off, in dry-run, or for a number outside the test prefixes", async () => {
  const off = world([readyRow()], { ...SETTINGS, send: { ...SEND, enabled: false } });
  const calls = [];
  assert.equal((await sendReadyDrafts({ ...deps(off), fetchFn: fetchOk(calls) })).enabled, false);
  assert.equal(calls.length, 0);

  const dry = world([readyRow()], { ...SETTINGS, send: { ...SEND, dry_run: true } });
  const logs = [];
  const d1 = await sendReadyDrafts({ ...deps(dry), fetchFn: fetchOk(calls), log: (e) => logs.push(e) });
  assert.deepEqual([d1.dryRuns, d1.sent], [1, 0]);
  assert.equal(dry.tables.funnel_lead_drafts[0].state, "ready", "a dry run leaves the draft ready");
  assert.equal(dry.tables.funnel_lead_drafts[0].history.at(-1).state, "dry_run");
  assert.equal(dry.tables.funnel_lead_drafts[0].history.at(-1).record.leadStage, "test-add");
  assert.equal(dry.tables.funnel_lead_drafts[0].payload, null, "a dry run does not touch the draft's own payload");
  assert.ok(logs.includes("payload"));
  const d2 = await sendReadyDrafts({ ...deps(dry), fetchFn: fetchOk(calls) });
  assert.equal(d2.dryRuns, 0, "the same record is not logged again");
  assert.equal(calls.length, 0);

  const real = world([{ ...readyRow(), phone10: "9812345678", draft: { ...readyRow().draft, phone10: "9812345678" } }]);
  const s = await sendReadyDrafts({ ...deps(real), fetchFn: fetchOk(calls) });
  assert.deepEqual([s.sent, s.looked], [0, 0], "an out-of-scope draft is filtered before sending");
  assert.equal(calls.length, 0);
  assert.equal(real.tables.funnel_lead_drafts[0].state, "ready");
});

test("run: only DL / LL holders; a draft with no 4W licence is left alone", async () => {
  const none = readyRow({ sources: { events: [{ event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_none" } }, page("booking_schedule", 3)] }, reason: "abandoned" });
  const w = world([none]);
  const calls = [];
  const s = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk(calls) });
  assert.deepEqual([s.sent, s.skipped], [0, 1]);
  assert.equal(calls.length, 0);
});

test("run: a CRM refusal is retried later (with a delay), up to the attempt cap", async () => {
  const w = world([readyRow()]);
  const calls = [];
  const bad = async (url, init) => { calls.push(1); return { status: 400, text: async () => '{"error":"bad"}' }; };
  const a = await sendReadyDrafts({ ...deps(w), fetchFn: bad });
  assert.deepEqual([a.failed, a.sent], [1, 0]);
  let row = w.tables.funnel_lead_drafts[0];
  assert.deepEqual([row.state, row.attempts, row.last_error], ["failed", 1, "http 400"]);
  // too early: nothing
  row.updated_at = iso(59);
  assert.equal((await sendReadyDrafts({ ...deps(w, { now: () => at(60) }), fetchFn: bad })).skipped, 1);
  assert.equal(calls.length, 1);
  // after the delay: tried again, and this time it works
  row.updated_at = new Date(at(60).getTime() - (RETRY_MINUTES[0] + 1) * 60_000).toISOString();
  const ok = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk([]) });
  assert.equal(ok.sent, 1);
  assert.equal(w.tables.funnel_lead_drafts[0].state, "sent");
  assert.equal(w.tables.funnel_lead_drafts[0].attempts, 2);
  // the cap
  const capped = world([readyRow({ row: { state: "failed", attempts: 4, updated_at: iso(-1000) } })]);
  assert.equal((await sendReadyDrafts({ ...deps(capped), fetchFn: bad })).skipped, 1);
  assert.equal(calls.length, 1);
});

test("run: no answer at all (or a 5xx) is UNCLEAR: parked, never re-sent by itself", async () => {
  const w = world([readyRow()]);
  const boom = async () => { throw new Error("socket hang up"); };
  const a = await sendReadyDrafts({ ...deps(w), fetchFn: boom });
  assert.deepEqual([a.unclear, a.sent], [1, 0]);
  assert.equal(w.tables.funnel_lead_drafts[0].state, "unclear");
  const again = await sendReadyDrafts({ ...deps(w), fetchFn: fetchOk([]) });
  assert.equal(again.looked, 0, "an unclear draft waits for a human");
  const w2 = world([readyRow()]);
  const s5 = await sendReadyDrafts({ ...deps(w2), fetchFn: async () => ({ status: 502, text: async () => "bad gateway" }) });
  assert.equal(s5.unclear, 1);
});

test("run: a row stuck in 'sending' is parked as unclear; two runners cannot both send", async () => {
  const stuck = world([readyRow({ row: { state: "sending", updated_at: new Date(at(60).getTime() - STUCK_SENDING_MS - 1000).toISOString() } })]);
  const s = await sendReadyDrafts({ ...deps(stuck), fetchFn: fetchOk([]) });
  assert.equal(s.unclear, 1);
  assert.equal(stuck.tables.funnel_lead_drafts[0].state, "unclear");

  // a second runner took the row between the read and the claim: the conditional update claims nothing and nothing is posted
  const w = world([readyRow()]);
  const calls = [];
  const racing = { ...w.client, from: (t) => {
    const b = w.client.from(t);
    if (t !== "funnel_lead_drafts") return b;
    const upd = b.update.bind(b);
    b.update = (patch) => { if (patch.state === "sending") w.tables.funnel_lead_drafts[0].state = "sending"; return upd(patch); };
    return b;
  } };
  const r = await sendReadyDrafts({ ...deps(w), client: racing, fetchFn: fetchOk(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.sent, 0);
});

test("run: without a webhook address nothing is claimed or sent", async () => {
  const w = world([readyRow()]);
  const s = await sendReadyDrafts({ client: w.client, env: () => undefined, fetchFn: fetchOk([]), now: () => at(60) });
  assert.deepEqual([s.sent, s.skipped], [0, 1]);
  assert.equal(w.tables.funnel_lead_drafts[0].state, "ready");
});

// ───────── it touches nothing else ─────────
test("the sender is its own function; the draft modules stay network-free; the existing Cratio paths are not edited", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const fn = read("cratio-lead-send/index.ts");
  assert.match(fn, /x-cron-secret/);
  assert.match(fn, /sendReadyDrafts/);
  const sender = read("_shared/cratioSender.ts");
  for (const existing of ["licenceActions", "dpHandler", "outbox", "funnel_outbox", "abandonedLead", "cratioAnchors"]) {
    assert.doesNotMatch(sender.replace(/^\s*\/\/.*$/gm, ""), new RegExp(existing), `the sender does not use ${existing}`);
  }
});

test("a customer who asked for a callback and then paid: held by default, updated when the webhook is confirmed to update by phone", async () => {
  const history = [{ state: "sent", reason: "callback_requested", http: 200 }];
  const paidAfterCallback = () => readyRow({ sources: { callbacks: [{ reason: "no_preferred_slot" }], bookings: [PAID] }, row: { history } });
  // default: the webhook can only create, so no duplicate lead is posted and the update is held
  const held = world([paidAfterCallback()]);
  const heldCalls = [];
  const heldResult = await sendReadyDrafts({ ...deps(held), fetchFn: fetchOk(heldCalls) });
  assert.deepEqual([heldCalls.length, heldResult.unclear], [0, 1]);
  // confirmed webhook upsert: the SAME phone is posted again with the paid stage, the full total and the UPDATE note
  const upsert = world([paidAfterCallback()], { ...SETTINGS, send: { ...SEND, stage: null, webhook_updates_existing: true } });
  const calls = [];
  const sent = await sendReadyDrafts({ ...deps(upsert), fetchFn: fetchOk(calls) });
  assert.equal(sent.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.leadStage, "CLOSED WON");
  assert.equal(calls[0].body.phone, "+91" + upsert.tables.funnel_lead_drafts[0].phone10);
  assert.match(calls[0].body.additionalNotes, /UPDATE: this customer was sent earlier as "callback_requested"/);
  assert.ok(Number(calls[0].body.courseFee) > 0 && calls[0].body.courseFee === calls[0].body.expectedRevenue);
});
