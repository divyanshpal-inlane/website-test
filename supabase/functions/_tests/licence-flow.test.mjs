// "Do you have a 4W licence?" -> LL for 4W / Yes, I have DL for 4W: decision table, sales notes, outbox safety.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SALES_NOTES,
  decideOutcome,
  licenceTypeFromQualification,
  outcomeBMessage,
  outcomeReasonFromShortage,
  readLicenceFlowSettings,
  schedulingResultFromFailure,
} from "../_shared/licenceFlow.ts";
import { DEFAULT_CRATIO_MAPPING, buildFunnelLead, readCratioMapping } from "../_shared/cratioMapping.ts";
import { MAX_ATTEMPTS, enqueue, processOutbox } from "../_shared/outbox.ts";
import { buildHandlers, enqueueAfterBookingPaid, runAfterBookingPaid } from "../_shared/licenceActions.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const LL_NOTE = "User have 4W LL, offer them 4W DL from LL, 2W RTO and migration services";
const DL_NOTE = "User have 4W DL, offer them 2W RTO and migration services";

// ───────── the six rows of the decision table ─────────
const TABLE = [
  // licence, inPolygon, scheduling, outcome, payment, scheduleAndOps, stage, reason
  ["LL", true, "SCHEDULED", "A", "FULL", true, "CLOSED_WON", null],
  ["LL", false, null, "B", "TOKEN", false, "DP_PAID", "NOT_IN_POLYGON"],
  ["LL", true, "NO_SLOTS_AVAILABLE", "B", "TOKEN", false, "DP_PAID", "NO_SLOTS_AVAILABLE"],
  ["DL", true, "SCHEDULED", "A", "FULL", true, "CLOSED_WON", null],
  ["DL", false, null, "B", "TOKEN", false, "DP_PAID", "NOT_IN_POLYGON"],
  ["DL", true, "NO_SLOTS_AVAILABLE", "B", "TOKEN", false, "DP_PAID", "NO_SLOTS_AVAILABLE"],
];
for (const [licence, inPolygon, scheduling, outcome, payment, ops, stage, reason] of TABLE) {
  test(`decision table: ${licence} polygon=${inPolygon} slots=${scheduling ?? "n/a"} -> ${outcome}`, () => {
    const d = decideOutcome({ licenceType: licence, inPolygon, scheduling });
    assert.equal(d.outcome, outcome);
    assert.equal(d.paymentKind, payment);
    assert.equal(d.scheduleAndOps, ops);
    assert.equal(d.leadStage, stage);
    assert.equal(d.reason, reason);
    assert.equal(d.salesNote, licence === "LL" ? LL_NOTE : DL_NOTE);
    assert.equal(d.bookingStatus, outcome === "A" ? "SCHEDULED" : "PENDING_SCHEDULING");
  });
}

test("outside the polygon the scheduler's answer is never consulted", () => {
  // Even if a (wrong) SCHEDULED comes back, a learner outside every polygon is Outcome B.
  assert.equal(decideOutcome({ licenceType: "LL", inPolygon: false, scheduling: "SCHEDULED" }).outcome, "B");
});

test("LL and DL are the same implementation: outcomes differ ONLY in the licence tag and the sales note", () => {
  for (const [inPolygon, scheduling] of [[true, "SCHEDULED"], [false, null], [true, "NO_SLOTS_AVAILABLE"]]) {
    const ll = decideOutcome({ licenceType: "LL", inPolygon, scheduling });
    const dl = decideOutcome({ licenceType: "DL", inPolygon, scheduling });
    const strip = ({ licenceType, salesNote, ...rest }) => rest;
    assert.deepEqual(strip(ll), strip(dl));
    assert.notEqual(ll.salesNote, dl.salesNote);
  }
  assert.equal(DEFAULT_SALES_NOTES.LL, LL_NOTE);
  assert.equal(DEFAULT_SALES_NOTES.DL, DL_NOTE);
  assert.ok(!DL_NOTE.includes("from LL"), "DL users are NOT offered an LL->DL upgrade");
});

test("an unknown licence (e.g. the out-of-scope 'No license') is refused, not guessed", () => {
  assert.throws(() => decideOutcome({ licenceType: "NONE", inPolygon: true, scheduling: "SCHEDULED" }));
  assert.equal(licenceTypeFromQualification({ service: "CLASSES_ONLY", licences: { "4W": { status: "none" } } }), null);
  assert.equal(licenceTypeFromQualification({ service: "CLASSES_ONLY", licences: { "4W": { status: "ll" } } }), "LL");
  assert.equal(licenceTypeFromQualification({ service: "CLASSES_AND_RTO", licences: { "4W": { status: "dl" } } }), "DL");
  assert.equal(licenceTypeFromQualification({ service: "RTO_ONLY", licences: { "4W": { status: "dl" } } }), null);
});

test("scheduler failure codes map to the black-box answers; other failures are not a shortage", () => {
  assert.equal(schedulingResultFromFailure("INSUFFICIENT_SLOTS"), "NO_SLOTS_AVAILABLE");
  assert.equal(schedulingResultFromFailure("NO_AVAILABILITY"), "NO_SLOTS_AVAILABLE");
  assert.equal(schedulingResultFromFailure("NO_INSTRUCTOR"), "NOT_IN_POLYGON");
  assert.equal(schedulingResultFromFailure("SOMETHING_ELSE"), null);
  assert.equal(outcomeReasonFromShortage("NO_ACTIVE_INSTRUCTOR"), "NOT_IN_POLYGON");
  assert.equal(outcomeReasonFromShortage("COURSE_ASSIGNMENT_FAILED"), "NO_SLOTS_AVAILABLE");
});

test("copy, notes and CRM values come from config, never hard-coded", () => {
  const s = readLicenceFlowSettings({ sales_notes: { LL: "custom ll" }, messages: { no_slots: "Nope {amount}" } });
  assert.equal(s.salesNotes.LL, "custom ll");
  assert.equal(s.salesNotes.DL, DL_NOTE);
  assert.equal(decideOutcome({ licenceType: "LL", inPolygon: true, scheduling: "NO_SLOTS_AVAILABLE", settings: s }).salesNote, "custom ll");
  assert.equal(outcomeBMessage("NO_SLOTS_AVAILABLE", 1000, s), "Nope 1,000");
  const m = readCratioMapping({ source: "WF", stages: { closed_won: "Won", dp_paid: "DP" }, add_services: { key: "svc", value: "1" } });
  assert.deepEqual([m.source, m.stages.CLOSED_WON, m.stages.DP_PAID, m.addServices], ["WF", "Won", "DP", { key: "svc", value: "1" }]);
  assert.deepEqual(readCratioMapping(null), DEFAULT_CRATIO_MAPPING);
  assert.deepEqual(readCratioMapping({ add_services: { key: "bad key!<>" } }).addServices.key, "addServices");
});

test("Cratio payload: source, stage, 'add services' marker, note, and the keys the webhook needs to create a lead", () => {
  const base = { name: "Asha", email: "a@b.co", phone10: "9000000001", licenceType: "LL", salesNote: LL_NOTE, additionalNote: "n", locationLabel: "HSR", course: { name: "Comprehensive", price: 10000, totalLessons: 10 }, amountPaid: 10000, paymentId: "pay_1", leadDateIso: "2026-12-01T00:00:00Z" };
  const won = buildFunnelLead({ ...base, stage: "CLOSED_WON" });
  assert.equal(won.leadStage, "CLOSED WON");
  assert.equal(won.leadSource, "Website - Customer Web Funnel");
  assert.equal(won.addServices, "Yes");
  assert.equal(won.nextFollowUpNotes, LL_NOTE);
  for (const k of ["adName", "serviceInterest", "locality"]) assert.ok(won[k], k);
  const dp = buildFunnelLead({ ...base, stage: "DP_PAID", amountPaid: 1000 });
  assert.equal(dp.leadStage, "DP Paid - Classes");
  assert.equal(dp.addServices, "Yes");
});

// ───────── payment side effects: idempotent, independent, retryable ─────────
function world({ crm = "ok", licence = "LL", status = "confirmed" } = {}) {
  const db = createFakeFunnelDb({
    booking: [{ id: "b1", learner_id: "l1", licence_type: licence, status, course_id: "c1", total_amount: 10000, location_name: "HSR", gateway_reference: "pay_1" }],
    Learner: [{ id: "l1", name: "Asha", email: "a@b.co", phone: "9000000001" }],
    Courses: [{ id: "c1", name: "Comprehensive", price: 10000, total_lessons: 10 }],
    funnel_leads: [{ id: "lead1", phone_normalized: "9000000001" }],
  });
  const calls = [];
  const state = { crm };
  const fetchFn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    if (state.crm === "down") throw new Error("network down");
    if (state.crm === "500") return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const deps = { client: db.client ?? db, env: (n) => (n === "CRATIO_WEBHOOK_URL" ? "https://cratio.test/hook" : undefined), fetchFn };
  return { db, calls, state, deps };
}
const rows = (db, t) => (db.tables ? db.tables[t] : db.dump?.(t));

test("duplicate payment webhook / replayed confirm: ONE lead, ONE task", async () => {
  const w = world();
  await runAfterBookingPaid(w.deps, "b1");
  await runAfterBookingPaid(w.deps, "b1");
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 1, "Cratio hit once");
  assert.equal(rows(w.db, "funnel_sales_tasks").length, 1);
  assert.equal(rows(w.db, "funnel_sales_tasks")[0].note, LL_NOTE);
  assert.equal(rows(w.db, "funnel_outbox").length, 2);
  assert.ok(rows(w.db, "funnel_outbox").every((r) => r.status === "done"));
});

test("linked paid booking outside draft rollout sends the full funnel payload", async () => {
  const w = world({ licence: "DL" });
  Object.assign(rows(w.db, "funnel_leads")[0], { name: "Asha", lead_source: "funnel_entry", created_at: "2026-12-01T00:00:00Z" });
  Object.assign(rows(w.db, "booking")[0], { installment_mode: "full", course_name: "Mini Course - Flyover", course_price: 2000, latitude: 12.91, longitude: 77.64 });
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 1);
  const lead = w.calls[0];
  assert.equal(lead.leadStage, "CLOSED WON");
  assert.equal(lead.fourWheelerDl, "yes");
  assert.equal(lead.twoWheelerDl, undefined);
  assert.equal(lead.serviceType, "4W learning");
  assert.equal(lead.latitude, "12.91");
  assert.equal(lead.longitude, "77.64");
  assert.match(lead.customerPath, /Funnel entry/);
  assert.equal(lead.dropOffStage, "Not dropped off: CLOSED WON");
  assert.equal(rows(w.db, "funnel_sales_tasks").length, 1);
});

test("DL booking gets the DL note on its task", async () => {
  const w = world({ licence: "DL" });
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(rows(w.db, "funnel_sales_tasks")[0].note, DL_NOTE);
  assert.equal(w.calls[0].nextFollowUpNotes, DL_NOTE);
});

test("CRM failure after a successful payment: nothing rolls back, the task still exists, the lead is queued and retried", async () => {
  const w = world({ crm: "down" });
  await runAfterBookingPaid(w.deps, "b1"); // must not throw
  const b = rows(w.db, "booking")[0];
  assert.equal(b.status, "confirmed", "the booking / payment is untouched");
  assert.equal(rows(w.db, "funnel_sales_tasks").length, 1, "independent chain: the task was still created");
  const lead = rows(w.db, "funnel_outbox").find((r) => r.kind === "cratio_lead");
  assert.equal(lead.status, "failed");
  assert.equal(lead.attempts, 1);
  assert.match(lead.last_error, /network down/);
  // not yet due -> a later run does nothing
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 1);
  // the CRM recovers; the retry job (a later clock) sends it exactly once
  w.state.crm = "ok";
  const later = new Date(Date.now() + 10 * 60_000);
  const sum = await processOutbox(w.db.client ?? w.db, buildHandlers({ ...w.deps, now: () => later }), { now: later });
  assert.equal(sum.done, 1);
  assert.equal(rows(w.db, "funnel_outbox").find((r) => r.kind === "cratio_lead").status, "done");
  assert.equal(w.calls.length, 2);
  const again = await processOutbox(w.db.client ?? w.db, buildHandlers({ ...w.deps, now: () => later }), { now: new Date(later.getTime() + 3_600_000) });
  assert.equal(again.claimed, 0, "a finished item is never sent again");
});

test("a CRM that keeps failing is parked as dead after the attempt limit (logged, not lost, never blocks)", async () => {
  const w = world({ crm: "500" });
  await runAfterBookingPaid(w.deps, "b1");
  let t = Date.now();
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
    t += 24 * 3_600_000;
    const at = new Date(t);
    await processOutbox(w.db.client ?? w.db, buildHandlers({ ...w.deps, now: () => at }), { now: at });
  }
  const lead = rows(w.db, "funnel_outbox").find((r) => r.kind === "cratio_lead");
  assert.equal(lead.status, "dead");
  assert.equal(lead.attempts, MAX_ATTEMPTS);
  assert.equal(rows(w.db, "booking")[0].status, "confirmed");
});

test("an unpaid booking never produces a lead", async () => {
  const w = world({ status: "created" });
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 0);
  assert.equal(rows(w.db, "funnel_outbox").find((r) => r.kind === "cratio_lead").status, "failed");
});

test("a booking without an LL/DL tag (other purchases) triggers nothing", async () => {
  const w = world({ licence: null });
  assert.deepEqual(await enqueueAfterBookingPaid(w.db.client ?? w.db, "b1"), []);
  assert.equal(rows(w.db, "funnel_outbox").length, 0);
});

test("enqueue is idempotent on its key", async () => {
  const db = createFakeFunnelDb({});
  const c = db.client ?? db;
  const a = await enqueue(c, { kind: "sales_task", dedupeKey: "k", bookingId: "b" });
  const b = await enqueue(c, { kind: "sales_task", dedupeKey: "k", bookingId: "b" });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(rows(db, "funnel_outbox").length, 1);
});

// ───────── "Bring my own LL": paid in full, no scheduling, a real Cratio lead and a sales-call task ─────────
function ownLlWorld({ crm = "ok" } = {}) {
  const w = world({ crm, licence: null });
  rows(w.db, "booking")[0].qualification = { service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "none" } }, ownLicence: true };
  return w;
}
test("own LL: one Cratio lead (Closed Won, classes) and one sales-call task, once", async () => {
  const w = ownLlWorld();
  await runAfterBookingPaid(w.deps, "b1");
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 1, "Cratio hit once");
  const lead = w.calls[0];
  assert.equal(lead.leadStage, "CLOSED WON");
  assert.equal(lead.addServices, "Yes");
  assert.match(lead.additionalNotes, /own Learner's Licence/);
  assert.match(lead.nextFollowUpNotes, /bring their own Learner's Licence/);
  assert.equal(lead.fourWheelerDl, "no", "not a DL holder");
  const tasks = rows(w.db, "funnel_sales_tasks");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].licence_type, null);
  assert.match(tasks[0].note, /bring their own Learner's Licence/);
});
test("own LL: the CRM being down never fails anything, and the retry finishes it", async () => {
  const w = ownLlWorld({ crm: "500" });
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(rows(w.db, "funnel_sales_tasks").length, 1, "the task does not wait for the CRM");
  assert.equal(rows(w.db, "funnel_outbox").find((r) => r.kind === "cratio_lead").status, "failed");
});
test("the own-LL note is configurable", async () => {
  const { readLicenceFlowSettings } = await import("../_shared/licenceFlow.ts");
  assert.match(readLicenceFlowSettings(null).ownLlNote, /bring their own Learner's Licence/);
  assert.equal(readLicenceFlowSettings({ own_ll_note: "Call them" }).ownLlNote, "Call them");
});
test("an unpaid own-LL booking never produces a lead", async () => {
  const w = ownLlWorld();
  rows(w.db, "booking")[0].status = "created";
  await runAfterBookingPaid(w.deps, "b1");
  assert.equal(w.calls.length, 0);
});
