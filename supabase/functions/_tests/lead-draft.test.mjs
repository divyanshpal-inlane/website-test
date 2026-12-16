// The Cratio lead draft (shadow mode): one JSON per phone number, a lead only when the journey ENDS, nothing sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildCratioRecord,
  buildDraft,
  buildNote,
  decide,
  isFunnelLead,
  readSyncSettings,
  stableHash,
  wentOutOfZone,
} from "../_shared/leadDraft.ts";
import { loadSettings, syncDraftAfterBooking, syncDraftForLeadId, syncDrafts, syncLead } from "../_shared/leadDraftStore.ts";
import { funnelRestRecord } from "../_shared/cratioFunnelRest.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const T0 = new Date("2026-12-04T10:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const iso = (min) => at(min).toISOString();
const page = (key, min) => ({ event_name: "page_viewed", occurred_at: iso(min), properties: { page_key: key } });
const lead = (o = {}) => ({ id: "lead1", name: "Asha", email: "a@b.co", phone10: "9000000001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), ...o });
const SETTINGS = readSyncSettings({ mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) });
const src = (o = {}) => ({ lead: lead(), events: [], bookings: [], shortages: [], callbacks: [], ...o });
const decideNow = (s, minutes) => {
  const d = buildDraft(s);
  return decide(s, d, SETTINGS, at(minutes));
};

// ───────── settings ─────────
test("settings: off unless a mode AND a start time are set; stage names are never guessed", () => {
  assert.equal(readSyncSettings(null).mode, "off");
  assert.equal(readSyncSettings({ mode: "shadow" }).mode, "off", "no start time -> nothing is ever drafted");
  const s = readSyncSettings({ mode: "shadow", enabled_from: "2026-12-04T00:00:00Z" });
  assert.deepEqual([s.mode, s.waitMinutes, s.stages, s.leadSource], ["shadow", 60, {}, null]);
  assert.equal(readSyncSettings({ mode: "nonsense", enabled_from: "2026-12-04T00:00:00Z" }).mode, "off");
  assert.equal(readSyncSettings({ mode: "live", wait_minutes: 1, enabled_from: "2026-12-04T00:00:00Z" }).waitMinutes, 60, "an out-of-range wait falls back");
  const c = readSyncSettings({ mode: "shadow", enabled_from: "2026-12-04T00:00:00Z", stages: { booking_paid: "Closed Won", bogus: "x" }, labels: { notes: "Remarks" }, lead_source: "Web" });
  assert.deepEqual([c.stages, c.labels.notes, c.leadSource], [{ booking_paid: "Closed Won" }, "Remarks", "Web"]);
});

// ───────── the draft follows the visitor ─────────
test("the draft reflects the journey: location, licence, course, steps; and changes when the visitor changes their mind", () => {
  const events = [
    page("home", 1),
    { event_name: "location_entered", occurred_at: iso(2), properties: { locality: "HSR Layout", serviceable: true } },
    { event_name: "dl_status_selected", occurred_at: iso(3), properties: { dl_status: "4W_none" } },
    page("booking_plan", 3),
    page("booking_schedule", 4),
  ];
  const d1 = buildDraft(src({ events }));
  assert.deepEqual([d1.journey.location, d1.journey.licence4W, d1.journey.lastStep, d1.journey.serviceable], ["HSR Layout", "none", "booking_schedule", true]);
  assert.deepEqual(d1.journey.steps, ["home", "booking_plan", "booking_schedule"]);
  // he goes back and says he holds a DL: the draft follows, nothing else to change by hand
  const d2 = buildDraft(src({ events: [...events, { event_name: "dl_status_selected", occurred_at: iso(6), properties: { dl_status: "4W_dl" } }] }));
  assert.equal(d2.journey.licence4W, "dl");
});

test("selections: LL+DL, LL only, bring my own LL, from what was booked", () => {
  const b = (o) => ({ id: "b1", status: "created", course_id: "c1", course_name: "Comprehensive", qualification: { licences: { "4W": { status: "none" } } }, ...o });
  assert.equal(buildDraft(src({ bookings: [b({ rto_lines: [{ code: "rto_4w_ll_dl" }] })] })).selections.licenceService, "LL_DL");
  assert.equal(buildDraft(src({ bookings: [b({ rto_lines: [{ code: "rto_4w_ll" }] })] })).selections.licenceService, "LL");
  const own = buildDraft(src({ bookings: [b({ qualification: { licences: { "4W": { status: "none" } }, ownLicence: true }, rto_lines: [] })] }));
  assert.deepEqual([own.selections.licenceService, own.journey.path], ["OWN_LL", "own_ll"]);
  assert.equal(buildDraft(src({ bookings: [b({ qualification: { licences: { "4W": { status: "dl" } } } })] })).journey.path, "classes");
});

// ───────── when does it end? ─────────
test("a visitor who is still active is a draft: no lead yet", () => {
  assert.deepEqual(decideNow(src({ events: [page("booking_plan", 2)] }), 30), { state: "draft", endReason: null });
});
test("a visitor who goes quiet for the wait becomes ready; one minute earlier is still a draft", () => {
  const s = src({ lead: lead({ last_activity_at: iso(5) }) });
  assert.equal(decideNow(s, 5 + 59).state, "draft");
  assert.deepEqual(decideNow(s, 5 + 60), { state: "ready", endReason: "left_early" }, "nothing but the sign-up: left before the licence question");
  const dl = src({ lead: lead({ last_activity_at: iso(5) }), events: [{ event_name: "dl_status_selected", occurred_at: iso(3), properties: { dl_status: "4W_dl" } }, page("booking_plan", 4)] });
  assert.deepEqual(decideNow(dl, 5 + 60), { state: "ready", endReason: "abandoned" });
});
test("every end: paid booking, paid down payment, callback request, the thank-you page", () => {
  assert.equal(decideNow(src({ bookings: [{ id: "b", status: "confirmed", total_amount: 10000 }] }), 6).endReason, "booking_paid");
  assert.equal(decideNow(src({ bookings: [{ id: "b", status: "payment_completed", total_amount: 10000 }] }), 6).endReason, "booking_paid");
  assert.equal(decideNow(src({ bookings: [{ id: "b", status: "created" }] }), 6).state, "draft", "an unpaid booking is not an end");
  assert.equal(decideNow(src({ shortages: [{ id: "s", payment_status: "paid", dp_amount: 1000 }] }), 6).endReason, "dp_paid");
  assert.equal(decideNow(src({ shortages: [{ id: "s", payment_status: "pending" }] }), 6).state, "draft");
  assert.equal(decideNow(src({ callbacks: [{ reason: "2w_other_state" }] }), 6).endReason, "callback_requested");
  assert.equal(decideNow(src({ events: [page("booking_success", 6)] }), 6).endReason, "thank_you");
});
test("priority: a payment wins, otherwise a confirmed callback wins over later telemetry", () => {
  const all = src({ bookings: [{ id: "b", status: "confirmed" }], callbacks: [{ reason: "x" }], events: [page("booking_success", 6)] });
  assert.equal(decideNow(all, 6).endReason, "booking_paid");
  assert.equal(decideNow(src({ callbacks: [{ reason: "x", created_at: iso(5) }], events: [page("booking_success", 6)] }), 6).endReason, "callback_requested");
});
test("before payment, a confirmed callback stays ready after late client activity", () => {
  const s = src({
    callbacks: [{ reason: "2w_other_state", created_at: iso(6), updated_at: iso(8) }],
    events: [{ event_name: "expert_contact_requested", occurred_at: iso(7), properties: {} }],
  });
  assert.equal(decideNow(s, 9).endReason, "callback_requested");
  s.events.push({ event_name: "rto_services_changed", occurred_at: iso(10), properties: {} });
  assert.equal(decideNow(s, 11).endReason, "callback_requested");
});

test("outside the activation zone: a lead too (after the wait), saying so", () => {
  const out = src({ events: [page("booking_plan", 2), page("booking_not_in_zone", 3)] });
  assert.equal(wentOutOfZone(out.events), true);
  assert.deepEqual(decideNow(out, 5), { state: "draft", endReason: null }, "they may still try another place");
  assert.deepEqual(decideNow(out, 5 + 600), { state: "ready", endReason: "outside_area" });
  assert.equal(buildDraft(out).journey.segment, "outside");
  // he then tries another location that works: the later schedule page wins
  const back = src({ events: [page("booking_not_in_zone", 3), page("booking_schedule", 8)] });
  assert.equal(wentOutOfZone(back.events), false);
  assert.equal(decideNow(back, 8 + 90).endReason, "left_early");
  // a white-zone visitor (in the zone, no instructor yet) reaches the schedule page, so is a normal lead
  assert.equal(wentOutOfZone([page("booking_plan", 1), page("booking_schedule", 2), page("booking_down_payment", 3)]), false);
});

// ───────── the record ─────────
test("the record uses the CRM labels, is deterministic, and never guesses a stage or source name", () => {
  const events = [{ event_name: "location_entered", occurred_at: iso(2), properties: { locality: "HSR Layout" } }, { event_name: "dl_status_selected", occurred_at: iso(3), properties: { dl_status: "4W_dl" } }];
  const s = src({ events, bookings: [{ id: "b1", status: "confirmed", course_name: "Comprehensive", total_amount: 10000, qualification: { licences: { "4W": { status: "dl" } } } }] });
  const d = buildDraft(s);
  const a = buildCratioRecord(d, "booking_paid", SETTINGS);
  assert.equal(a.record["Contact Name"], "Asha");
  assert.equal(a.record["Mobile"], "9000000001");
  assert.equal(a.record["Email"], "a@b.co");
  assert.equal(a.record["Lead Date"], "2026-12-04");
  assert.match(a.record["Additional Notes"], /Paid in full\./);
  assert.match(a.record["Additional Notes"], /has a 4W driving licence/);
  assert.match(a.record["Additional Notes"], /Course: Comprehensive/);
  assert.match(a.record["Additional Notes"], /Paid Rs 10000 in full/);
  assert.ok(!("Stage" in a.record) && !("Lead Source" in a.record), "not configured -> left out");
  assert.deepEqual(a.missing, ["stage:booking_paid", "lead_source"]);
  const configured = readSyncSettings({ mode: "shadow", enabled_from: iso(-1000), stages: { booking_paid: "Closed Won" }, lead_source: "Web Funnel", labels: { stage: "Lead Stage" } });
  const b = buildCratioRecord(d, "booking_paid", configured);
  assert.equal(b.record["Lead Stage"], "Closed Won");
  assert.equal(b.record["Lead Source"], "Web Funnel");
  assert.deepEqual(b.missing, []);
  assert.equal(stableHash(a), stableHash(buildCratioRecord(buildDraft(s), "booking_paid", SETTINGS)), "same draft, same fingerprint");
  assert.notEqual(stableHash(a), stableHash(b));
});
test("isFunnelLead: the sign-up marker, a booking page, a booking, a down payment or a callback; nothing else", () => {
  const base = src({ lead: lead({ lead_source: null }) });
  assert.equal(isFunnelLead(base), false);
  assert.equal(isFunnelLead(src({ lead: lead({ lead_source: "funnel_entry" }) })), true);
  assert.equal(isFunnelLead({ ...base, events: [page("courses", 1)] }), false, "a content page is not the funnel");
  assert.equal(isFunnelLead({ ...base, events: [page("booking_schedule", 1)] }), true);
  assert.equal(isFunnelLead({ ...base, bookings: [{ id: "b", status: "created" }] }), true);
  assert.equal(isFunnelLead({ ...base, shortages: [{ id: "s" }] }), true);
  assert.equal(isFunnelLead({ ...base, callbacks: [{ reason: "x" }] }), true);
  assert.deepEqual(decideNow({ ...base, events: [page("courses", 1)] }, 5 + 600), { state: "excluded", endReason: null });
});

test("a visitor with no name still gets a usable record; the note never invents anything", () => {
  const d = buildDraft(src({ lead: lead({ name: "", email: "" }) }));
  const r = buildCratioRecord(d, "abandoned", SETTINGS);
  assert.equal(r.record["Contact Name"], "Website visitor 0001");
  assert.ok(!("Email" in r.record));
  assert.equal(buildNote(d, "abandoned"), "Website funnel: Left the website without paying.");
});

// ───────── the store ─────────
function world({ settings = { mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) }, leadOver = {}, extra = {} } = {}) {
  return createFakeFunnelDb({
    app_settings: [{ key: "cratio_lead_sync", value: settings }],
    funnel_leads: [{ id: "lead1", name: "Asha", email: "", phone_normalized: "9000000001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), ...leadOver }],
    lead_events: [{ id: "e1", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(1), properties: { page_key: "booking_plan" } }],
    Learner: [{ id: "l1", phone: "9000000001" }],
    Courses: [{ id: "c1", name: "Comprehensive", price: 10000, total_lessons: 10 }],
    funnel_lead_drafts: [],
    ...extra,
  });
}
const drafts = (db) => db.tables.funnel_lead_drafts;
const run = (db, min) => syncDrafts({ client: db.client ?? db, now: () => at(min) });

test("store: a new visitor gets a draft, and re-running changes nothing", async () => {
  const db = world();
  const a = await run(db, 10);
  assert.deepEqual([a.synced, a.changed], [1, 1]);
  assert.equal(drafts(db).length, 1);
  assert.equal(drafts(db)[0].state, "draft");
  assert.equal(drafts(db)[0].draft.journey.lastStep, "booking_plan");
  const b = await run(db, 11);
  assert.equal(b.considered, 0, "nothing new: not even looked at again");
  assert.equal(drafts(db)[0].history.length, 1);
});
test("store: quiet for the wait -> ready (abandoned) with the record that would be sent; nothing is sent anywhere", async () => {
  const db = world();
  await run(db, 10);
  const s = await run(db, 5 + 61);
  assert.equal(s.ready, 1);
  const d = drafts(db)[0];
  assert.deepEqual([d.state, d.end_reason], ["ready", "left_early"]);
  assert.equal(d.payload.record["Mobile"], "9000000001");
  assert.deepEqual(d.payload.missing, ["stage:left_early", "lead_source"]);
  assert.equal(d.cratio_form_id ?? null, null);
  assert.equal(d.history.length, 2);
});
test("store: Cratio gets the current course and licence quote the customer saw, not the old catalogue price", async () => {
  const db = world({ extra: { lead_events: [
    { id: "e1", lead_id: "lead1", event_name: "course_selected", occurred_at: iso(2), properties: { course_id: "c1", course_price: 7000 } },
    { id: "e2", lead_id: "lead1", event_name: "rto_services_changed", occurred_at: iso(3), properties: { service: "CLASSES_AND_RTO", course_price: 7000, rto_total: 4000, total: 11000 } },
    { id: "e3", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(4), properties: { page_key: "booking_review" } },
  ] } });
  await run(db, 10);
  const s = await run(db, 5 + 61);
  assert.equal(s.ready, 1);
  const d = drafts(db)[0].draft;
  assert.deepEqual([d.selections.course.price, d.selections.quotedTotal], [7000, 11000], "the shared catalogue price (10000) must not win");
  const rec = funnelRestRecord(d, drafts(db)[0].end_reason);
  assert.deepEqual([rec["Course Fee"], rec["Expected Revenue"], rec["Price Offered"]], [11000, 11000, 11000], "one combined price everywhere");
});

test("store: a legacy quote event with no breakdown keeps the previous fallback, never a wrong total", async () => {
  const db = world({ extra: { lead_events: [
    { id: "e1", lead_id: "lead1", event_name: "course_selected", occurred_at: iso(2), properties: { course_id: "c1", course_price: 10000 } },
    { id: "e2", lead_id: "lead1", event_name: "rto_services_changed", occurred_at: iso(3), properties: { service: "CLASSES_AND_RTO", rto_count: 1, total: 0 } },
    { id: "e3", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(4), properties: { page_key: "booking_review" } },
  ] } });
  await run(db, 10);
  await run(db, 5 + 61);
  const d = drafts(db)[0].draft;
  assert.equal(d.selections.quotedTotal, null);
  assert.equal(funnelRestRecord(d, drafts(db)[0].end_reason)["Expected Revenue"], 10000);
});

test("store: he comes back and pays -> the SAME draft becomes ready for the new end, with its history", async () => {
  const db = world();
  await run(db, 10);
  await run(db, 5 + 61); // abandoned
  db.tables.booking.push({ id: "b1", learner_id: "l1", status: "confirmed", course_id: "c1", course_name: "Comprehensive", total_amount: 10000, qualification: { licences: { "4W": { status: "dl" } } }, created_at: iso(200) });
  db.tables.funnel_leads[0].last_activity_at = iso(205);
  await run(db, 206);
  assert.equal(drafts(db).length, 1, "still one draft per person");
  const d = drafts(db)[0];
  assert.deepEqual([d.state, d.end_reason], ["ready", "booking_paid"]);
  assert.deepEqual(d.history.map((h) => h.reason), [null, "left_early", "booking_paid"]);
  assert.match(d.payload.record["Additional Notes"], /Paid in full/);
});
test("store: the payment hook makes the draft ready at once (no waiting for the sweep) and never throws", async () => {
  const db = world({ extra: { booking: [{ id: "b1", learner_id: "l1", status: "confirmed", course_id: "c1", total_amount: 10000, created_at: iso(6) }] } });
  await syncDraftAfterBooking(db.client ?? db, "b1", () => at(7));
  assert.equal(drafts(db)[0].end_reason, "booking_paid");
  await syncDraftAfterBooking({ from() { throw new Error("db down"); } }, "b1"); // must not throw
  await syncDraftForLeadId({ from() { throw new Error("db down"); } }, "lead1");
});
test("store: a visitor outside the activation zone becomes an outside_area lead after the wait", async () => {
  const db = world({ extra: { lead_events: [{ id: "e1", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(2), properties: { page_key: "booking_not_in_zone" } }] } });
  await run(db, 5 + 600);
  assert.deepEqual([drafts(db)[0].state, drafts(db)[0].end_reason, drafts(db)[0].payload], ["ready", "outside_area", { reason: "outside_area", record: drafts(db)[0].payload.record, missing: drafts(db)[0].payload.missing }]);
});
test("store: mode off, no start time, or a lead from before the start time -> nothing is written", async () => {
  for (const settings of [{ mode: "off", enabled_from: iso(-1000) }, { mode: "shadow" }]) {
    const db = world({ settings });
    const s = await run(db, 100);
    assert.equal(s.disabled, "off");
    assert.equal(drafts(db).length, 0);
  }
  const old = world({ settings: { mode: "shadow", wait_minutes: 60, enabled_from: iso(3) } });
  await run(old, 100);
  assert.equal(drafts(old).length, 0, "leads created before the start are never replayed");
});
test("store: a lead from another form on the website is never a lead from here; a funnel visitor whose lead_source was later overwritten still is", async () => {
  const other = world({ leadOver: { lead_source: "course_pricing" }, extra: { lead_events: [{ id: "e1", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(1), properties: { page_key: "courses" } }] } });
  await run(other, 100);
  assert.deepEqual([drafts(other)[0].state, drafts(other)[0].payload], ["excluded", null], "no booking pages, no booking: not a funnel visitor");
  // upsertLead() writes lead_source = NULL on a repeat capture: the booking pages he viewed still make him a funnel visitor
  const nulled = world({ leadOver: { lead_source: null } });
  await run(nulled, 5 + 61);
  assert.deepEqual([drafts(nulled)[0].state, drafts(nulled)[0].end_reason], ["ready", "left_early"]);
  assert.equal(drafts(nulled)[0].draft.funnel, true);
});
test("first payment wins over later purchases, enquiries, and form changes", () => {
  const s = src({
    shortages: [{ id: "dp", payment_status: "paid", course_name: "Reserved course", dp_amount: 1000, paid_at: iso(10) }],
    bookings: [{ id: "course", status: "confirmed", course_name: "Later purchase", total_amount: 9000, paid_at: iso(20) }],
    callbacks: [{ reason: "no_4w_no_2w", created_at: iso(25) }],
    events: [{ event_name: "rto_services_changed", occurred_at: iso(26), properties: {} }],
    eventCourse: { id: "later", name: "Later selection", price: 123, lessons: 2 },
  });
  const draft = buildDraft(s);
  assert.equal(decide(s, draft, SETTINGS, at(30)).endReason, "dp_paid");
  assert.equal(draft.selections.course.name, "Reserved course");
  assert.equal(draft.payment.amount, 1000);
});

test("a hosted course payment is the final stage before the booking is confirmed", async () => {
  const db = world({ extra: {
    booking: [{ id: "b1", learner_id: "l1", course_id: "c1", status: "created", total_amount: 10000, created_at: iso(1) }],
    enrollment: [{ learner_id: "l1", course_id: "c1", payment_id: "p1", acquired_via_funnel: true }],
    payment: [{ id: "p1", status: "completed", created_at: iso(2), updated_at: iso(3) }],
    funnel_callback_requests: [{ lead_id: "lead1", reason: "no_4w_no_2w", created_at: iso(2) }],
  } });
  await run(db, 10);
  assert.equal(drafts(db)[0].end_reason, "booking_paid");
  assert.equal(drafts(db)[0].draft.payment.amount, 10000);
});

test("a legacy priority-hold payment locks the stored draft when the customer later buys a course", async () => {
  const db = world({ extra: {
    funnel_priority_holds: [{ id: "hold", phone_normalized: "9000000001", status: "paid", course_id: "c1", amount: 1000, paid_at: iso(3) }],
  } });
  await run(db, 10);
  db.tables.booking.push({ id: "later", learner_id: "l1", status: "confirmed", total_amount: 10000, updated_at: iso(25) });
  db.tables.funnel_leads[0].last_activity_at = iso(30);
  await run(db, 31);
  assert.equal(drafts(db)[0].end_reason, "dp_paid");
  assert.equal(drafts(db)[0].draft.payment.amount, 1000);
});

test("store: a paid draft keeps its snapshot after later activity", async () => {
  const db = world();
  await run(db, 10);
  Object.assign(drafts(db)[0], { state: "sent", end_reason: "booking_paid", cratio_form_id: "F-1", payload_hash: "h1", payload: { keep: true } });
  db.tables.funnel_leads[0].last_activity_at = iso(300);
  await run(db, 400);
  const d = drafts(db)[0];
  assert.deepEqual([d.state, d.end_reason, d.cratio_form_id, d.payload_hash, d.payload], ["sent", "booking_paid", "F-1", "h1", { keep: true }]);
  assert.equal(d.draft.lead.lastActivityAt, iso(5));
});
test("store: one bad lead does not stop the others", async () => {
  const db = world();
  db.tables.funnel_leads.push({ id: "lead2", name: "Ravi", phone_normalized: "9000000002", lead_source: "funnel_entry", created_at: iso(1), last_activity_at: iso(6) });
  const client = db.client ?? db;
  const real = client.from.bind(client);
  client.from = (t) => {
    const q = real(t);
    if (t === "lead_events") {
      const eq = q.select.bind(q);
      q.select = (...a) => {
        const sel = eq(...a);
        const origEq = sel.eq.bind(sel);
        sel.eq = (col, val) => { if (val === "lead1") throw new Error("boom"); return origEq(col, val); };
        return sel;
      };
    }
    return q;
  };
  const s = await syncDrafts({ client, now: () => at(10) });
  assert.equal(s.failed, 1);
  assert.equal(s.synced, 1);
});

// ───────── it never talks to Cratio ─────────
test("the draft modules have no network access at all", () => {
  const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const NETWORK = /\bfetch\s*\(|XMLHttpRequest|https?:\/\/|Deno\.env|CRATIO_/;
  for (const f of ["leadDraft.ts", "leadDraftStore.ts"]) {
    assert.doesNotMatch(strip(readFileSync(new URL(`../_shared/${f}`, import.meta.url), "utf8")), NETWORK, f);
  }
  assert.doesNotMatch(strip(readFileSync(new URL("../lead-draft-sync/index.ts", import.meta.url), "utf8")), /\bfetch\s*\(|CRATIO_/, "the function does not send anything either");
});


// ───────── v2: what Sales gets for a customer with a licence (DL / LL holders) ─────────
const PAID_DL = {
  id: "b1", status: "confirmed", course_id: "c1", course_name: "Mini Course - Flyover", total_amount: "4000", installment_mode: "first_half", installment1_amount: "2000",
  qualification: { licences: { "4W": { status: "dl" } } }, location_name: "HSR Layout",
  learner_preferences: { startDate: "2026-12-15", flexible: false, cells: [{ day: 1, band: "9-12" }, { day: 3, band: "9-12" }, { day: 3, band: "18-21" }] },
};
const LESSONS = [
  { booking_id: "b1", date: "2026-12-17", start_time: "10:00:00", status: "tentative" },
  { booking_id: "b1", date: "2026-12-15", start_time: "09:00:00", status: "tentative" },
];

test("v2 draft for a paid DL holder: preferences, proposed schedule, payment mode, and Ops' decision", () => {
  const d = buildDraft(src({ bookings: [PAID_DL], lessons: LESSONS }));
  assert.equal(d.v, 7);
  assert.deepEqual(d.selections.preferences, { startDate: "2026-12-15", flexible: false, days: ["Monday", "Wednesday"], times: ["9 AM–12 PM", "6–9 PM"] });
  assert.deepEqual(d.selections.schedule, { lessonCount: 2, first: { date: "2026-12-15", startTime: "09:00:00" }, state: "held", instructor: null });
  assert.deepEqual([d.payment.status, d.payment.mode, d.payment.amount, d.payment.total, d.payment.dueLater], ["paid", "first_half", 2000, 4000, 2000]);
  assert.equal(d.ops, null);
  // Ops approves: the lessons become booked and the decision is in the draft
  const approved = buildDraft(src({ bookings: [PAID_DL], lessons: LESSONS.map((l) => ({ ...l, status: "booked" })), decisions: [{ booking_id: "b1", decision: "approved", reason: null, decided_at: iso(30) }] }));
  assert.equal(approved.selections.schedule.state, "booked");
  assert.deepEqual([approved.ops.decision, approved.ops.reason], ["approved", null]);
  const rejected = buildDraft(src({ bookings: [PAID_DL], lessons: LESSONS, decisions: [{ booking_id: "b1", decision: "rejected", reason: "Name does not match", decided_at: iso(30) }] }));
  assert.deepEqual([rejected.ops.decision, rejected.ops.reason], ["rejected", "Name does not match"]);
});

test("v2 note for Sales carries the schedule, payment split and Ops' decision", () => {
  const s = src({ bookings: [PAID_DL], lessons: LESSONS, decisions: [{ booking_id: "b1", decision: "approved", decided_at: iso(30) }] });
  const note = buildNote(buildDraft(s), "booking_paid");
  assert.match(note, /Free on Monday, Wednesday; 9 AM–12 PM, 6–9 PM\./);
  assert.match(note, /Proposed schedule: 2 classes from Tue, 15 Dec 2026 9:00 AM \(waiting for Ops approval\)\./);
  assert.match(note, /Paid Rs 2000 now \(first half\), Rs 2000 due after the first class\./);
  assert.match(note, /Ops: approved\./);
  assert.ok(note.length <= 1500);
});

test("no slot: the scheduler's 'nothing available' message ends the journey at once, until the visitor gets to the review page", () => {
  const problem = { event_name: "availability_problem", occurred_at: iso(10), properties: { scenario: "none", page_key: "booking_schedule" } };
  const s = src({ events: [page("booking_schedule", 9), problem] });
  const d = buildDraft(s);
  assert.equal(d.signals.availabilityProblem, "none");
  assert.deepEqual(decide(s, d, SETTINGS, at(11)), { state: "ready", endReason: "no_slot" });
  assert.match(buildNote(d, "no_slot"), /No slot for the chosen days and times\./);
  // the same visitor then finds a schedule and reaches review: the problem no longer counts
  const s2 = src({ events: [page("booking_schedule", 9), problem, page("booking_review", 15)] });
  assert.equal(buildDraft(s2).signals.availabilityProblem, null);
  assert.equal(decide(s2, buildDraft(s2), SETTINGS, at(16)).state, "draft");
  const slotsNoDate = buildDraft(src({ events: [{ ...problem, properties: { scenario: "slots_no_date" } }] }));
  assert.equal(slotsNoDate.signals.availabilityProblem, "slots_no_date");
});

test("expert request and a failed payment each end the journey; a paid booking always wins", () => {
  const expert = src({ events: [page("booking_schedule", 3), { event_name: "expert_contact_requested", occurred_at: iso(4), properties: {} }] });
  assert.equal(decide(expert, buildDraft(expert), SETTINGS, at(5)).endReason, "expert_requested");
  const failed = src({ events: [page("booking_review", 3), { event_name: "payment_failed", occurred_at: iso(4), properties: {} }] });
  assert.equal(decide(failed, buildDraft(failed), SETTINGS, at(5)).endReason, "payment_failed");
  const paid = src({ bookings: [PAID_DL], events: [{ event_name: "payment_failed", occurred_at: iso(4), properties: {} }, { event_name: "expert_contact_requested", occurred_at: iso(2), properties: {} }] });
  assert.equal(decide(paid, buildDraft(paid), SETTINGS, at(5)).endReason, "booking_paid");
  // A callback made afterwards takes priority before payment.
  const cb = src({ callbacks: [{ reason: "no_preferred_slot", created_at: iso(3) }], events: [{ event_name: "expert_contact_requested", occurred_at: iso(2), properties: {} }] });
  assert.equal(decide(cb, buildDraft(cb), SETTINGS, at(5)).endReason, "callback_requested");
});
