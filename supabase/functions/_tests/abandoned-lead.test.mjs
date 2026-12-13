// Funnel entry capture (name + phone, no price lock) and the abandoned-lead job (visitor gave details, did not pay).
import { test } from "node:test";
import assert from "node:assert/strict";

import { capturePriceLead, readPricingExperimentConfig, validateEntryFields } from "../_shared/priceGate.ts";
import {
  buildAbandonedNote,
  buildAbandonedPayload,
  processAbandonedLeads,
  readAbandonSettings,
  summariseJourney,
  MAX_ATTEMPTS,
} from "../_shared/abandonedLead.ts";
import { createFakeFunnelDb, installNoNetworkGuard } from "./support/fakeFunnelDb.mjs";

const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const entry = (db, over = {}) =>
  capturePriceLead(db.client, { entry: true, config: readPricingExperimentConfig(null), secret: null, clientSessionId: SESSION, name: "Dhivya Ganesh", phone: "9916973137", email: "", pagePath: "/book", attribution: { utm_source: "facebook", utm_campaign: "Manual Targeted" }, ...over });

// ───────────────────────── funnel entry capture ─────────────────────────

test("entry validation: name and phone are required, email is optional but checked when given", () => {
  assert.equal(validateEntryFields({ name: "Dhivya Ganesh", phone: "99169 73137", email: "" }).ok, true);
  assert.equal(validateEntryFields({ name: "Dhivya Ganesh", phone: "+91 9916973137", email: "a@b.co" }).ok, true);
  assert.deepEqual(validateEntryFields({ name: "D", phone: "123", email: "" }), { ok: false, fields: ["name", "phone"] });
  assert.deepEqual(validateEntryFields({ name: "Dhivya", phone: "9916973137", email: "not-an-email" }), { ok: false, fields: ["email"] });
  assert.deepEqual(validateEntryFields({ name: "Dhivya", phone: "5916973137", email: "" }), { ok: false, fields: ["phone"] });
});

test("entry capture: creates the lead without email, needs no experiment and no secret, makes no outbound call", async () => {
  const guard = installNoNetworkGuard();
  try {
    const db = createFakeFunnelDb();
    const out = await entry(db);
    assert.equal(out.ok, true);
    assert.equal(out.status, 200);
    assert.equal(out.body.priceUnlockProof, null, "no price lock, no proof");
    const [lead] = db.tables.funnel_leads;
    assert.deepEqual([lead.name, lead.phone_normalized, lead.email, lead.lead_source], ["Dhivya Ganesh", "9916973137", null, "funnel_entry"]);
    assert.equal(db.tables.lead_sessions[0].lead_id, lead.id, "the session is tied to the lead");
    assert.equal(db.tables.lead_events.filter((e) => e.event_name === "lead_captured").length, 1);
    assert.equal(guard.calls.length, 0);
  } finally {
    guard.restore();
  }
});

test("entry capture: a repeat (same phone) matches the lead, never duplicates it or the lead_captured event", async () => {
  const db = createFakeFunnelDb();
  await entry(db);
  const again = await entry(db, { name: "Someone Else" });
  assert.equal(again.body.matchedExistingLead, true);
  assert.equal(db.tables.funnel_leads.length, 1);
  assert.equal(db.tables.funnel_leads[0].name, "Dhivya Ganesh", "an existing name is never overwritten");
  assert.equal(db.tables.lead_events.filter((e) => e.event_name === "lead_captured").length, 1);
});

test("entry capture: bad details and a bad session are refused with nothing stored", async () => {
  const db = createFakeFunnelDb();
  const bad = await entry(db, { phone: "123" });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.error.fields, ["phone"]);
  const noSession = await entry(db, { clientSessionId: "nope" });
  assert.equal(noSession.status, 422);
  assert.equal(db.tables.funnel_leads.length, 0);
});

test("the old price-unlock capture still requires an email; with the experiment off it captures a plain lead (older pages need one to hold times)", async () => {
  const db = createFakeFunnelDb();
  const off = await capturePriceLead(db.client, { config: readPricingExperimentConfig(null), secret: "s", clientSessionId: SESSION, name: "Dhivya Ganesh", email: "a@b.co", phone: "9916973137" });
  assert.equal(off.status, 200);
  assert.ok(!off.body.priceUnlockProof, "no unlock proof: nothing is locked");
  const on = await capturePriceLead(db.client, { config: readPricingExperimentConfig({ enabled: true }), secret: "s", clientSessionId: SESSION, name: "Dhivya Ganesh", email: "", phone: "9916973137" });
  assert.equal(on.status, 422);
});

// ───────────────────────── settings, notes and payload ─────────────────────────

test("abandon settings: off unless enabled WITH a start time; wait is bounded", () => {
  assert.deepEqual(readAbandonSettings(undefined), { enabled: false, waitMinutes: 30, enabledFrom: null, cratioEnabled: false });
  assert.equal(readAbandonSettings({ enabled: true }).enabled, false, "no start time: nothing is ever sent");
  const s = readAbandonSettings({ enabled: true, enabled_from: "2026-12-01T00:00:00Z", wait_minutes: 45, cratio_enabled: true });
  assert.deepEqual([s.enabled, s.waitMinutes, s.enabledFrom, s.cratioEnabled], [true, 45, "2026-12-01T00:00:00.000Z", true]);
  assert.equal(readAbandonSettings({ enabled: true, enabled_from: "2026-12-01T00:00:00Z", wait_minutes: 1 }).waitMinutes, 30);
  assert.equal(readAbandonSettings({ enabled: true, enabled_from: "garbage" }).enabled, false);
});

const ev = (event_name, at, extra = {}) => ({ event_name, occurred_at: at, page_path: null, properties: {}, ...extra });
const ctx = (over = {}) => ({
  name: "Dhivya Ganesh", email: "", phone10: "9916973137", firstSeenIso: "2026-12-01T05:00:00.000Z", lastSeenIso: "2026-12-01T05:12:00.000Z",
  events: [ev("page_viewed", "2026-12-01T05:00:00Z", { page_path: "/book" }), ev("location_entered", "2026-12-01T05:01:00Z"), ev("dl_status_selected", "2026-12-01T05:02:00Z"), ev("course_selected", "2026-12-01T05:03:00Z"), ev("page_viewed", "2026-12-01T05:04:00Z", { page_path: "/book/schedule" })],
  courseName: "Comprehensive/Beginner's course", courseLessons: 10, coursePrice: 10000, locationLabel: "Kasavanahalli",
  utm: { source: "facebook", medium: "paid_social", campaign: "Manual Targeted" }, ...over,
});

test("journey: only what the events show, in plain words", () => {
  const j = summariseJourney(ctx().events);
  assert.deepEqual(j.steps, ["entered a location", "answered the 4-wheeler licence question", "chose a course"]);
  assert.equal(j.lastPage, "schedule / slots");
  assert.equal(summariseJourney([]).steps.length, 0);
  assert.equal(summariseJourney([ev("supply_gap_logged", "2026-12-01T05:00:00Z")]).dpOffered, true);
  assert.ok(summariseJourney([ev("supply_gap_logged", "2026-12-01T05:00:00Z")]).steps.includes("was offered the down payment but did not pay"));
});

test("additional note: says they came to the funnel and did not pay or buy, with when, where and what, on one line", () => {
  const n = buildAbandonedNote(ctx());
  assert.match(n, /^WEBSITE FUNNEL - DID NOT PAY \/ BUY ANYTHING \| User came to the funnel and gave details but did not pay or buy anything \|/);
  assert.ok(n.includes("First seen 1 Dec 2026 10:30 IST") && n.includes("Last active 1 Dec 2026 10:42 IST"));
  assert.ok(n.includes("Last page: schedule / slots") && n.includes("Location: Kasavanahalli"));
  assert.ok(n.includes("They entered a location, answered the 4-wheeler licence question, chose a course"));
  assert.ok(n.includes("Course looked at: Comprehensive/Beginners course - 10 lessons - Rs 10,000"));
  assert.ok(n.includes("Came from: facebook / paid_social / Manual Targeted"));
  assert.ok(!/[\r\n'"]/.test(n), "no characters the CRM mangles");
  assert.match(buildAbandonedNote(ctx({ events: [], courseName: null, locationLabel: null })), /They had not chosen anything yet/);
  assert.ok(buildAbandonedNote(ctx()).length <= 1500);
});

test("payload: contact, source, notes and course; no lead stage; empty values omitted; keys overridable", () => {
  const p = buildAbandonedPayload(ctx());
  assert.deepEqual([p.name, p.phone, p.leadSource, p.source, p.funnelStatus], ["Dhivya Ganesh", "919916973137", "Website", "Website", "not_paid"]);
  assert.ok(!("email" in p) && !("leadStage" in p));
  assert.deepEqual([p.adName, p.serviceInterest, p.locality], ["Website Funnel - Not Paid", "Comprehensive/Beginner's course", "Kasavanahalli"], "the keys the CRM webhook needs to create a lead");
  assert.match(p.additionalNotes, /DID NOT PAY \/ BUY ANYTHING/);
  assert.equal(p.nextFollowUpNotes, "FUNNEL VISITOR - NO PAYMENT - CALL TO HELP THEM BOOK");
  assert.deepEqual([p.courseFee, p.courseTenure, p.courseApplicable, p.customerLocation], ["10000", "10 Hours", undefined, "Kasavanahalli"]);
  assert.deepEqual([p.utm_source, p.campaignName], ["facebook", "Manual Targeted"]);
  const q = buildAbandonedPayload(ctx({ email: "a@b.co", courseName: null, courseLessons: null, coursePrice: null }), { additionalNotes: "Additional Notes", funnelStatus: null });
  assert.equal(q.email, "a@b.co");
  assert.ok(q["Additional Notes"] && !("additionalNotes" in q) && !("funnelStatus" in q) && !("courseFee" in q));
});

// ───────────────────────── the job ─────────────────────────

const NOW = new Date("2026-12-01T06:00:00.000Z");
const FROM = "2026-12-01T00:00:00.000Z";
const SETTINGS = { key: "funnel_abandon", value: { enabled: true, enabled_from: FROM, wait_minutes: 30, cratio_enabled: true } };
const lead = (n, over = {}) => ({ id: `1000000${n}-0000-4000-8000-000000000000`, phone_normalized: `99000000${String(n).padStart(2, "0")}`, name: `Visitor ${n}`, email: null, phone: null, created_at: "2026-12-01T05:00:00.000Z", last_activity_at: "2026-12-01T05:10:00.000Z", lead_state: "captured", lead_source: "funnel_entry", abandoned_cratio_status: null, abandoned_cratio_attempts: 0, ...over });

function job({ leads, events = [], shortages = [], settings = SETTINGS, env = { CRATIO_DP_WEBHOOK_URL: "https://crm.example/hook" }, replies = [] } = {}) {
  const db = createFakeFunnelDb({
    app_settings: settings ? [settings] : [],
    funnel_leads: leads,
    lead_events: events.map((e, i) => ({ id: `e${i}`, ...e })),
    funnel_instructor_shortages: shortages,
    Courses: [{ id: "c1", name: "Mini Course - Flyover", total_lessons: 2, price: 2000 }],
  });
  const posts = [];
  let call = 0;
  const fetchFn = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    const r = replies[call++] ?? { status: 200, text: "Payload Received" };
    return { ok: r.status < 400, status: r.status, text: async () => r.text };
  };
  const run = () => processAbandonedLeads({ client: db.client, fetchFn, env: (n) => env[n] ?? "", now: () => NOW });
  return { db, posts, run };
}

test("job: a visitor quiet for the wait period who did not pay is sent once, then marked", async () => {
  const j = job({ leads: [lead(1)], events: [{ lead_id: lead(1).id, ...ev("page_viewed", "2026-12-01T05:00:00Z", { page_path: "/book" }) }] });
  const s = await j.run();
  assert.deepEqual([s.sent, s.failed, s.considered], [1, 0, 1]);
  assert.equal(j.posts.length, 1);
  assert.equal(j.posts[0].url, "https://crm.example/hook");
  assert.equal(j.posts[0].body.phone, "919900000001");
  assert.match(j.posts[0].body.additionalNotes, /DID NOT PAY \/ BUY ANYTHING/);
  const row = j.db.tables.funnel_leads[0];
  assert.deepEqual([row.abandoned_cratio_status, row.abandoned_cratio_attempts], ["sent", 1]);
  assert.deepEqual(row.abandoned_cratio_response, { httpStatus: 200, body: "Payload Received" });
  assert.ok(row.abandoned_cratio_at);
  const again = await j.run();
  assert.equal(j.posts.length, 1, "a lead is never sent twice");
  assert.equal(again.considered, 0);
});

test("job: not yet quiet, converted, paid (event or down payment), or created before the start time are never sent", async () => {
  const leads = [
    lead(1, { last_activity_at: "2026-12-01T05:45:00.000Z" }), // active 15 min ago
    lead(2, { lead_state: "converted" }),
    lead(3), // paid: payment_success event
    lead(4), // paid: down payment
    lead(5, { created_at: "2026-11-30T05:00:00.000Z", last_activity_at: "2026-11-30T05:10:00.000Z" }), // before the start
    lead(6), // the one that should go
    lead(7, { lead_source: "course_price_unlock" }), // an older kind of lead: not this job's
    lead(8, { lead_source: "popup" }),
  ];
  const j = job({
    leads,
    events: [{ lead_id: leads[2].id, ...ev("payment_success", "2026-12-01T05:20:00Z") }],
    shortages: [{ id: "s1", lead_id: leads[3].id, payment_status: "paid" }],
  });
  const s = await j.run();
  assert.equal(j.posts.length, 1);
  assert.equal(j.posts[0].body.name, "Visitor 6");
  assert.equal(s.sent, 1);
  assert.equal(s.skipped, 2, "the two paid leads are looked at and skipped");
  for (const i of [0, 1, 2, 3, 4, 6, 7]) assert.equal(j.db.tables.funnel_leads[i].abandoned_cratio_status, null);
});

test("job: nothing happens while the job is off, has no start time, has Cratio off, or no webhook", async () => {
  for (const [name, opts] of [
    ["no setting", { settings: null }],
    ["off", { settings: { key: "funnel_abandon", value: { enabled: false, enabled_from: FROM, cratio_enabled: true } } }],
    ["no start time", { settings: { key: "funnel_abandon", value: { enabled: true, cratio_enabled: true } } }],
    ["cratio off", { settings: { key: "funnel_abandon", value: { enabled: true, enabled_from: FROM, cratio_enabled: false } } }],
    ["no webhook", { env: {} }],
  ]) {
    const j = job({ leads: [lead(1)], ...opts });
    const s = await j.run();
    assert.equal(j.posts.length, 0, name);
    assert.ok(s.disabled, name);
    assert.equal(j.db.tables.funnel_leads[0].abandoned_cratio_status, null, name);
  }
});

test("job: a failing CRM is retried on the next run and sent once it works; attempts are capped", async () => {
  const j = job({ leads: [lead(1)], replies: [{ status: 500, text: "boom" }, { status: 200, text: "ok" }] });
  let s = await j.run();
  assert.deepEqual([s.sent, s.failed], [0, 1]);
  assert.deepEqual([j.db.tables.funnel_leads[0].abandoned_cratio_status, j.db.tables.funnel_leads[0].abandoned_cratio_attempts], ["failed", 1]);
  s = await j.run();
  assert.equal(s.sent, 1);
  assert.equal(j.db.tables.funnel_leads[0].abandoned_cratio_status, "sent");
  assert.equal(j.posts.length, 2);

  const capped = job({ leads: [lead(1, { abandoned_cratio_status: "failed", abandoned_cratio_attempts: MAX_ATTEMPTS })] });
  const c = await capped.run();
  assert.equal(capped.posts.length, 0);
  assert.equal(c.skipped, 1);
});

test("job: two runs at once send a lead exactly once", async () => {
  const j = job({ leads: [lead(1), lead(2)] });
  const [a, b] = await Promise.all([j.run(), j.run()]);
  assert.equal(j.posts.length, 2, "one post per lead, not per run");
  assert.equal(a.sent + b.sent, 2);
});

test("job: the course and location the visitor reached are in the notes", async () => {
  const l = lead(1);
  const j = job({
    leads: [l],
    events: [
      { lead_id: l.id, ...ev("location_entered", "2026-12-01T05:01:00Z", { properties: { locality: "Kasavanahalli" } }) },
      { lead_id: l.id, ...ev("course_selected", "2026-12-01T05:02:00Z", { properties: { course_id: "c1" } }) },
    ],
  });
  await j.run();
  const p = j.posts[0].body;
  assert.equal(p.courseApplicable, undefined, "unknown 4W status cannot choose a Yes/No option");
  assert.equal(p.courseFee, "2000");
  assert.ok(p.additionalNotes.includes("Location: Kasavanahalli") && p.additionalNotes.includes("Course looked at: Mini Course - Flyover - 2 lessons - Rs 2,000"));
});
