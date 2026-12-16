// EVERY visitor who gave a name and phone at the funnel entry becomes a lead, whatever happens next. This file walks all the
// cases: where the visitor stopped, what kind of customer they are, which test stage name each kind gets, and the update lead.
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDraft, decide, readSyncSettings, readSendSettings, END_REASONS, REASON_RANK } from "../_shared/leadDraft.ts";
import { buildLeadFromRules, stageFor, testStageName } from "../_shared/leadMapping.ts";
import { inSendScope } from "../_shared/leadOwnership.ts";
import { syncDrafts } from "../_shared/leadDraftStore.ts";
import { sendReadyDrafts } from "../_shared/cratioSender.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const T0 = new Date("2026-12-04T10:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const iso = (min) => at(min).toISOString();
const page = (key, min) => ({ event_name: "page_viewed", occurred_at: iso(min), properties: { page_key: key } });
const dlEv = (v, min = 2) => ({ event_name: "dl_status_selected", occurred_at: iso(min), properties: { dl_status: v } });
const ev = (name, min, properties = {}) => ({ event_name: name, occurred_at: iso(min), properties });
const lead = (o = {}) => ({ id: "lead1", name: "Asha", email: "a@b.co", phone10: "9000099001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), ...o });
const SETTINGS = readSyncSettings({ mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) });
const src = (o = {}) => ({ lead: lead(), events: [], bookings: [], shortages: [], callbacks: [], ...o });
const decideAt = (s, min) => decide(s, buildDraft(s), SETTINGS, at(min));
const QUIET = 5 + 61;
const paid = { id: "b1", status: "confirmed", total_amount: 4000, installment_mode: "full", qualification: { licences: { "4W": { status: "dl" } } } };

// ─────────── every case after sign-up ends as a lead (the table the owner asked for) ───────────
const CASES = [
  ["paid", src({ events: [dlEv("4W_dl")], bookings: [paid] }), 6, "booking_paid"],
  ["down payment paid (no schedule)", src({ events: [dlEv("4W_dl")], shortages: [{ id: "s", payment_status: "paid", dp_amount: 1000 }] }), 6, "dp_paid"],
  ["reached the thank-you page (not yet seen as paid)", src({ events: [dlEv("4W_dl"), page("booking_success", 6)] }), 6, "thank_you"],
  ["asked for a call back", src({ callbacks: [{ reason: "no_preferred_slot" }] }), 6, "callback_requested"],
  ["no slot offered", src({ events: [dlEv("4W_dl"), ev("availability_problem", 4, { scenario: "none" })] }), 6, "no_slot"],
  ["asked for an expert", src({ events: [ev("expert_contact_requested", 4)] }), 6, "expert_requested"],
  ["payment failed", src({ events: [dlEv("4W_dl"), ev("payment_failed", 4)] }), 6, "payment_failed"],
  ["left right after sign-up (before the licence question)", src({ events: [page("booking_plan", 2)] }), QUIET, "left_early"],
  ["left at the courses (licence known)", src({ events: [dlEv("4W_ll"), page("booking_plan", 3)] }), QUIET, "abandoned"],
  ["left at the schedule", src({ events: [dlEv("4W_dl"), page("booking_schedule", 4)] }), QUIET, "abandoned"],
  ["left at the payment page", src({ events: [dlEv("4W_dl"), page("booking_schedule", 3), page("booking_review", 4)] }), QUIET, "left_at_payment"],
  ["slots were taken, did not come back", src({ events: [dlEv("4W_dl"), page("booking_review", 3), page("booking_error", 4)] }), QUIET, "slots_taken"],
  ["down payment offered, left on that page", src({ events: [dlEv("4W_dl"), page("booking_schedule", 3), page("booking_down_payment", 4)] }), QUIET, "dp_not_paid"],
  ["down payment declined", src({ events: [dlEv("4W_dl"), page("booking_down_payment", 3), ev("priority_hold_declined", 4)] }), QUIET, "dp_not_paid"],
  ["outside our area", src({ events: [page("booking_plan", 2), page("booking_not_in_zone", 3)] }), QUIET, "outside_area"],
  ["no 4W licence, left", src({ events: [dlEv("4W_none"), page("booking_plan", 3)] }), QUIET, "abandoned"],
];
for (const [name, s, min, reason] of CASES) {
  test(`case: ${name} -> a ${reason} lead`, () => {
    const d = decideAt(s, min);
    assert.deepEqual([d.state, d.endReason], ["ready", reason]);
  });
}

test("a quiet visitor is not made a lead early, and every end reason is covered by a case above", () => {
  assert.equal(decideAt(src({ events: [page("booking_plan", 2)] }), 5 + 59).state, "draft");
  assert.equal(decideAt(src({ events: [page("booking_not_in_zone", 3)] }), 10).state, "draft");
  const covered = new Set(CASES.map((c) => c[3]));
  for (const r of END_REASONS) assert.ok(covered.has(r), `no case covers ${r}`);
});

test("nobody is left out: another form on the website is the only thing that is never a funnel lead", () => {
  const other = src({ lead: lead({ lead_source: "contact_form" }), events: [{ event_name: "page_viewed", occurred_at: iso(1), properties: { page_key: "contact" } }] });
  assert.equal(decideAt(other, QUIET).state, "excluded");
});

// ─────────── the kind of customer, and a TEST stage name per kind ───────────
test("segments: licence answer, no 4W licence, outside our area, licence unknown", () => {
  const seg = (s) => buildDraft(s).journey.segment;
  assert.equal(seg(src({ events: [dlEv("4W_dl")] })), "dl");
  assert.equal(seg(src({ events: [dlEv("4W_ll")] })), "ll");
  assert.equal(seg(src({ events: [dlEv("4W_none")] })), "none");
  assert.equal(seg(src({ events: [page("booking_not_in_zone", 3)] })), "outside");
  assert.equal(seg(src({ events: [page("booking_plan", 3)] })), "unknown");
});

test("test stage names: one per kind of case, so they are told apart until the real names are decided", () => {
  const all = new Set();
  for (const r of END_REASONS) for (const sg of ["dl", "ll", "none"]) all.add(testStageName(sg, false, r));
  assert.equal(all.size, END_REASONS.length * 3, "no two kinds share a stage");
  assert.equal(testStageName("dl", false, "booking_paid"), "test-dl-paid");
  assert.equal(testStageName("ll", false, "abandoned"), "test-ll-left");
  assert.equal(testStageName("none", false, "left_at_payment"), "test-none-left-at-payment");
  assert.equal(testStageName("outside", false, "outside_area"), "test-outside-area");
  assert.equal(testStageName("unknown", false, "left_early"), "test-left-early");
  assert.equal(testStageName("dl", true, "booking_paid"), "test-existing-paid");
});

test("stage order: kind+reason in the settings, then the reason, then the single stage, then the test name", () => {
  const d = buildDraft(src({ events: [dlEv("4W_dl")] }));
  assert.equal(stageFor({}, null, d, "abandoned"), "", "no stage for a visitor who just left: Cratio keeps its default");
  assert.equal(stageFor({}, "test-add", d, "abandoned"), "test-add");
  assert.equal(stageFor({ abandoned: "Cold" }, "test-add", d, "abandoned"), "Cold");
  assert.equal(stageFor({ abandoned: "Cold", "dl.abandoned": "Cold DL" }, "test-add", d, "abandoned"), "Cold DL");
  const settings = readSyncSettings({ mode: "shadow", enabled_from: iso(-5), stages: { "dl.abandoned": "A", "existing.booking_paid": "B", abandoned: "C", "bogus.abandoned": "x", "dl.bogus": "y" } });
  assert.deepEqual(settings.stages, { "dl.abandoned": "A", "existing.booking_paid": "B", abandoned: "C" });
});

test("scope: the sender and the older lead paths use the same kinds; unknown/outside are their own kinds", () => {
  const all = readSendSettings({ enabled: true, cases: ["dl", "ll", "none", "unknown", "outside"], all_phones: true });
  for (const k of ["dl", "ll", "none", "unknown", "outside", null]) assert.equal(inSendScope(all, k, "9876543210"), true, String(k));
  const holders = readSendSettings({ enabled: true, cases: ["dl", "ll"], all_phones: true });
  assert.equal(inSendScope(holders, "none", "9876543210"), false);
  assert.equal(inSendScope(holders, "unknown", "9876543210"), false);
  assert.equal(inSendScope(holders, null, "9876543210"), false);
});

// ─────────── the lead looks right for every kind ───────────
test("the lead for non-holders: its own ad name and service, no 2W add-on wording, and a follow-up that fits", () => {
  const none = buildDraft(src({ events: [dlEv("4W_none"), page("booking_plan", 3)] }));
  const l = buildLeadFromRules(none, "abandoned", { stage: "X", nowIso: iso(100) });
  assert.equal(l.adName, "Website Funnel - Lane driving (no 4W licence)");
  assert.equal(l.serviceInterest, "Driving classes and licence services");
  assert.equal(l.fourWheelerDl, "no");
  assert.equal(l.addServices, undefined);
  assert.doesNotMatch(l.nextFollowUpNotes, /2W RTO/);
  const early = buildDraft(src({ events: [page("booking_plan", 2)] }));
  const e = buildLeadFromRules(early, "left_early", { stage: "X", nowIso: iso(100) });
  assert.equal(e.adName, "Website Funnel - Lane driving (licence not given)");
  assert.equal(e.fourWheelerDl, undefined);
  assert.match(e.nextFollowUpNotes, /before saying which licence they hold/);
  assert.equal(e.locality, "Not given");
  const out = buildLeadFromRules(buildDraft(src({ events: [page("booking_not_in_zone", 3)] })), "outside_area", { stage: "X", nowIso: iso(100) });
  assert.match(out.additionalNotes, /outside our service area/);
  assert.equal(out.adName, "Website Funnel - Lane driving (outside service area)");
  // a holder keeps exactly the lead the funnel sent before
  const dl = buildLeadFromRules(buildDraft(src({ events: [dlEv("4W_dl")] })), "abandoned", { stage: "X", nowIso: iso(100) });
  assert.equal(dl.adName, "Website Funnel - 2W RTO add-on (4W DL holder)");
  assert.equal(dl.addServices, "Yes");
});

test("a returning customer and the same person with another number are flagged in the lead (still a lead)", () => {
  const d = buildDraft({ ...src({ events: [dlEv("4W_dl")] }), existingCustomer: true, otherNumbers: ["9811111111"] });
  assert.equal(d.customer.existing, true);
  const l = buildLeadFromRules(d, "abandoned", { stage: stageFor({}, null, d, "abandoned"), nowIso: iso(100) });
  assert.equal(l.leadStage, undefined, "an existing customer who only left has no stage either");
  assert.match(l.additionalNotes, /Existing Lane customer/);
  assert.match(l.additionalNotes, /Same email as other number\(s\): 9811111111/);
  assert.match(l.nextFollowUpNotes, /existing Lane customer/);
});

// ─────────── "left", then pays: an UPDATE lead ───────────
function world(settings) {
  return createFakeFunnelDb({
    app_settings: [{ key: "cratio_lead_sync", value: settings }],
    funnel_leads: [{ id: "lead1", name: "Asha", email: "", phone_normalized: "9000099001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5) }],
    lead_events: [{ id: "e1", lead_id: "lead1", event_name: "dl_status_selected", occurred_at: iso(1), properties: { dl_status: "4W_dl" } }, { id: "e2", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(2), properties: { page_key: "booking_review" } }],
    Learner: [{ id: "l1", phone: "9000099001", created_at: iso(300) }],
    Courses: [], funnel_lead_drafts: [],
  });
}
const base = { mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000), send: { enabled: true, cases: ["dl", "ll", "none", "unknown", "outside"], phone_prefixes: ["9000099"] } };
const sync = (db, min) => syncDrafts({ client: db.client ?? db, now: () => at(min) });
const sendAll = (db, min, posted) => sendReadyDrafts({ client: db.client ?? db, env: (n) => (n === "CRATIO_WEBHOOK_URL" ? "https://crm.example/h" : undefined), now: () => at(min), fetchFn: async (_u, init) => { posted.push(JSON.parse(init.body)); return { status: 200, text: async () => "Payload Received" }; } });

test("left at payment, sent; then he pays: the paid outcome is saved without reposting the webhook", async () => {
  const db = world(base);
  const posted = [];
  await sync(db, 10);
  await sync(db, QUIET + 5);
  await sendAll(db, QUIET + 6, posted);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].leadStage, undefined, "left at the payment page: a hot lead, the drop-off field says where");
  assert.doesNotMatch(posted[0].additionalNotes, /UPDATE/);
  // he comes back and pays
  db.tables.booking.push({ id: "b1", learner_id: "l1", status: "confirmed", total_amount: 4000, installment_mode: "full", qualification: { licences: { "4W": { status: "dl" } } }, created_at: iso(200) });
  db.tables.funnel_leads[0].last_activity_at = iso(205);
  await sync(db, 206);
  assert.equal(db.tables.funnel_lead_drafts[0].state, "ready");
  assert.equal(db.tables.funnel_lead_drafts[0].end_reason, "booking_paid");
  await sendAll(db, 207, posted);
  assert.equal(posted.length, 1);
  const row = db.tables.funnel_lead_drafts[0];
  assert.equal(row.state, "unclear");
  assert.equal(stageFor({}, null, row.draft, row.end_reason), "CLOSED WON");
  // nothing more happens by itself
  await sync(db, 400);
  await sendAll(db, 401, posted);
  assert.equal(posted.length, 1);
  // Ops approves later: noted only, not sent again (same rank)
  db.tables.funnel_review_decisions = [{ booking_id: "b1", decision: "approved", decided_at: iso(300) }];
  db.tables.funnel_leads[0].last_activity_at = iso(310);
  await sync(db, 311);
  await sendAll(db, 312, posted);
  assert.equal(posted.length, 1);
});

test("payment supersedes an unpaid lead even when pre-payment updates are switched off", async () => {
  const off = world({ ...base, send: { ...base.send, upgrade_resend: false } });
  const posted = [];
  await sync(off, 10);
  await sync(off, QUIET + 5);
  await sendAll(off, QUIET + 6, posted);
  off.tables.booking.push({ id: "b1", learner_id: "l1", status: "confirmed", total_amount: 4000, installment_mode: "full", qualification: { licences: { "4W": { status: "dl" } } }, created_at: iso(200) });
  off.tables.funnel_leads[0].last_activity_at = iso(205);
  await sync(off, 206);
  await sendAll(off, 207, posted);
  assert.equal(posted.length, 1, "webhook delivery must not create a duplicate");
  const row = off.tables.funnel_lead_drafts[0];
  assert.equal(row.state, "unclear");
  assert.equal(stageFor({}, null, row.draft, row.end_reason), "CLOSED WON");
  assert.ok(REASON_RANK.booking_paid > REASON_RANK.abandoned && REASON_RANK.thank_you === REASON_RANK.booking_paid);
});

// ───────── the FINAL stage rule, source, and the two funnel-tracking fields (one rule for every flow)
test("final stages: full payment = Closed Won; DP = DP Paid - Classes (4W DL/LL) or DP Paid - LL/DL (no licence); call back = Callback; nothing else has a stage", () => {
  const stage = (s, reason) => stageFor({}, null, buildDraft(s), reason);
  assert.equal(stage(src({ events: [dlEv("4W_dl")], bookings: [paid] }), "booking_paid"), "CLOSED WON");
  assert.equal(stage(src({ events: [dlEv("4W_ll")], bookings: [{ ...paid, qualification: { licences: { "4W": { status: "ll" } } } }] }), "booking_paid"), "CLOSED WON");
  assert.equal(stage(src({ events: [dlEv("4W_none")], bookings: [{ ...paid, qualification: { licences: { "4W": { status: "none" } } } }] }), "booking_paid"), "CLOSED WON");
  assert.equal(stage(src({ events: [dlEv("4W_dl")], shortages: [{ id: "s", payment_status: "paid", dp_amount: 1000 }] }), "dp_paid"), "DP Paid - Classes");
  assert.equal(stage(src({ events: [dlEv("4W_ll")], shortages: [{ id: "s", payment_status: "paid", dp_amount: 1000 }] }), "dp_paid"), "DP Paid - Classes");
  assert.equal(stage(src({ events: [dlEv("4W_none")], shortages: [{ id: "s", payment_status: "paid", dp_amount: 1000 }] }), "dp_paid"), "DP Paid - LL/DL");
  assert.equal(stage(src({ events: [dlEv("4W_none")], callbacks: [{ reason: "2w_other_state" }] }), "callback_requested"), "CALL BACK");
  // the outcomes with no payment use Cratio's own stage list; a visitor who simply left has no stage (Cratio's default NEW)
  const none = src({ events: [dlEv("4W_dl")] });
  assert.equal(stage(none, "expert_requested"), "CALL BACK");
  assert.equal(stage(none, "payment_failed"), "");
  assert.equal(stage(none, "left_at_payment"), "");
  assert.equal(stage(none, "no_slot"), "");
  assert.equal(stage(none, "slots_taken"), "");
  assert.equal(stage(none, "dp_not_paid"), "");
  assert.equal(stage(none, "outside_area"), "OUT OF BANGALORE");
  for (const r of ["abandoned", "left_early"]) assert.equal(stage(none, r), "", r);
});

test("the lead carries the one source, the path and the drop-off text; a customer who paid or asked for a call is not a drop-off", () => {
  const dropped = buildDraft(src({ events: [dlEv("4W_dl"), page("booking_review", 4)] }));
  const l1 = buildLeadFromRules(dropped, "left_at_payment", { stage: "", nowIso: iso(100) });
  assert.equal(l1.leadSource, "Website - Customer Web Funnel");
  assert.equal(l1.leadStage, undefined);
  assert.ok(l1.customerPath, "the path is sent");
  const paidDraft = buildDraft(src({ events: [dlEv("4W_dl")], bookings: [paid] }));
  const l2 = buildLeadFromRules(paidDraft, "booking_paid", { stage: "CLOSED WON", nowIso: iso(100) });
  assert.equal(l2.leadStage, "CLOSED WON");
  assert.match(l2.dropOffStage, /^Not dropped off: CLOSED WON/);
  assert.equal(l2.expectedRevenue, "4000");
  const cb = buildDraft(src({ events: [dlEv("4W_none")], callbacks: [{ reason: "2w_other_state" }] }));
  assert.match(buildLeadFromRules(cb, "callback_requested", { stage: "CALL BACK", nowIso: iso(100) }).dropOffStage, /^Not dropped off: CALL BACK/);
  assert.equal(buildLeadFromRules(dropped, "left_at_payment", { stage: "Hot Lead- Close to conversion", nowIso: iso(100) }).leadStage, "Hot Lead- Close to conversion");
});

test("webhook route: a lead already sent is NOT posted again just because its path grew (the webhook only creates; updates require REST)", async () => {
  const db = world(base);
  const posted = [];
  await sync(db, 10);
  await sync(db, QUIET + 5);
  await sendAll(db, QUIET + 6, posted);
  assert.equal(posted.length, 1);
  assert.ok(posted[0].customerPath && posted[0].dropOffStage, "path and drop-off text are on the lead");
  // more activity, same outcome (still left at the payment page)
  db.tables.lead_events.push({ id: "e9", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(QUIET + 10), properties: { page_key: "booking_review" } });
  db.tables.funnel_leads[0].last_activity_at = iso(QUIET + 10);
  await sync(db, QUIET + 11);
  await sendAll(db, QUIET + 12, posted);
  assert.equal(posted.length, 1, "no second lead for a longer path");
  assert.equal(db.tables.funnel_lead_drafts[0].state, "sent");
});

// ───────── payment priority and the latest completed action (the owner's rule), end to end through the store and the sender
test("payment locks the stage: a callback sent first is superseded by the payment, and later actions never change it", async () => {
  const db = world(base);
  const posted = [];
  db.tables.funnel_callback_requests.push({ id: "cb1", lead_id: "lead1", client_session_id: "s1", reason: "2w_other_state", preferred_time: "evening", created_at: iso(3) });
  await sync(db, 10);
  await sendAll(db, 12, posted);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].leadStage, "CALL BACK", "no payment: the latest completed action is the call back");
  // he pays a down payment
  db.tables.funnel_instructor_shortages.push({ id: "sh1", lead_id: "lead1", phone_normalized: "9000099001", payment_status: "paid", dp_amount: 1000, service: "CLASSES_ONLY", licence_type: "DL", created_at: iso(20), paid_at: iso(21) });
  db.tables.funnel_leads[0].last_activity_at = iso(22);
  await sync(db, 23);
  await sendAll(db, 24, posted);
  assert.equal(posted.length, 1);
  const row = db.tables.funnel_lead_drafts[0];
  assert.equal(row.state, "unclear");
  assert.equal(stageFor({}, null, row.draft, row.end_reason), "DP Paid - Classes", "payment supersedes the call back in the draft");
  // later actions: another call back, more page views, a stale form change
  db.tables.funnel_callback_requests.push({ id: "cb2", lead_id: "lead1", client_session_id: "s1", reason: "no_preferred_slot", created_at: iso(40) });
  db.tables.lead_events.push({ id: "e8", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(41), properties: { page_key: "booking_schedule" } });
  db.tables.funnel_leads[0].last_activity_at = iso(41);
  await sync(db, 42);
  await sendAll(db, 43, posted);
  await sync(db, 400);
  await sendAll(db, 401, posted);
  assert.equal(posted.length, 1, "nothing more is posted after the payment");
  assert.equal(db.tables.funnel_lead_drafts[0].end_reason, "dp_paid", "the payment stage is final");
});
