// Priority hold: "I can't find a preferred slot" -> preferences -> refundable deposit -> CRM lead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  CRATIO_LEAD_STAGE,
  TIME_SLOTS,
  buildAdditionalNote,
  buildPriorityHoldCratioBase,
  cleanText,
  normalizePreferences,
  readPriorityHoldSettings,
  summarisePreferences,
} from "../_shared/priorityHold.ts";
import { handlePriorityHold } from "../_shared/priorityHoldHandler.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const LEAD = "99999999-9999-4999-8999-999999999999";
const COURSE = "f60e5fdb-787a-4b40-844d-4e66416a6c8f";
const THU_EVENING = { day: 4, timeSlot: "15-18" };

// ───────────────────────── pure ─────────────────────────

test("preferences: at least one valid (day, time); duplicates collapse; sorted", () => {
  assert.equal(normalizePreferences(undefined).ok, false);
  assert.equal(normalizePreferences({}).ok, false);
  assert.equal(normalizePreferences({ slots: [] }).ok, false);
  assert.equal(normalizePreferences({ slots: [{ day: 7, timeSlot: "6-9" }] }).ok, false);
  assert.equal(normalizePreferences({ slots: [{ day: -1, timeSlot: "6-9" }] }).ok, false);
  assert.equal(normalizePreferences({ slots: [{ day: 1.5, timeSlot: "6-9" }] }).ok, false);
  assert.equal(normalizePreferences({ slots: [{ day: 1, timeSlot: "7-8" }] }).ok, false);
  assert.equal(normalizePreferences({ slots: [{ day: 1 }] }).ok, false);
  const got = normalizePreferences({ slots: [{ day: 5, timeSlot: "18-21" }, THU_EVENING, THU_EVENING, { day: 1, timeSlot: "6-9" }] });
  assert.equal(got.ok, true);
  assert.deepEqual(got.value.slots, [{ day: 1, timeSlot: "6-9" }, THU_EVENING, { day: 5, timeSlot: "18-21" }]);
});

test("preferences: flexible means every day and every offered time (42 slots: 5 AM - 6 AM is no longer offered), like the learner app", () => {
  const got = normalizePreferences({ flexible: true });
  assert.equal(got.ok, true);
  assert.equal(got.value.slots.length, 7 * TIME_SLOTS.length);
  assert.equal(got.value.flexible, true);
});

test("preferences: an absurd number of slots is refused", () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ day: i % 7, timeSlot: "6-9" }));
  assert.equal(normalizePreferences({ slots: many }).ok, false);
});

test("summary groups by day and names the bands; flexible says so", () => {
  const p = normalizePreferences({ slots: [THU_EVENING, { day: 5, timeSlot: "15-18" }, { day: 5, timeSlot: "18-21" }] }).value;
  assert.equal(summarisePreferences(p), "Thu 3 PM - 6 PM; Fri 3 PM - 6 PM, 6 PM - 9 PM");
  assert.equal(summarisePreferences(normalizePreferences({ flexible: true }).value), "Flexible - any day, any time");
});

test("settings: absent row = everything OFF; amount defaults to 1000 and is bounded", () => {
  assert.deepEqual(readPriorityHoldSettings(undefined), { enabled: false, amount: 1000, cratioEnabled: false });
  assert.deepEqual(readPriorityHoldSettings({ enabled: true, amount: 1500, cratio_enabled: true }), { enabled: true, amount: 1500, cratioEnabled: true });
  assert.equal(readPriorityHoldSettings({ enabled: true, amount: -5 }).amount, 1000);
  assert.equal(readPriorityHoldSettings({ enabled: true, amount: 12.5 }).amount, 1000);
  assert.equal(readPriorityHoldSettings({ enabled: "true" }).enabled, false);
});

test("the CRM note carries the amount, the preferences, what they tried and the course", () => {
  const note = buildAdditionalNote({
    amount: 1000,
    preferences: normalizePreferences({ slots: [THU_EVENING] }).value,
    attemptedTimes: ["10:00", "11:00"],
    attemptedStartDate: "2026-12-05",
    courseName: "Beginner course",
  });
  assert.equal(
    note,
    "Paid Rs 1,000 (refundable if no slot can be booked). Want classes at: Thu 3 PM - 6 PM. Tried on website: start 2026-12-05, 10:00, 11:00. Course: Beginner course.",
  );
  assert.ok(note.length <= 480);
  const huge = buildAdditionalNote({ amount: 1000, preferences: normalizePreferences({ flexible: true }).value, courseName: "x".repeat(500) });
  assert.ok(huge.length <= 480);
});

test("free text is stripped of control characters before it reaches the CRM", () => {
  assert.equal(cleanText("HSR\nLayout\t\u0000 Sector 2", 50), "HSR Layout Sector 2");
  assert.equal(cleanText(123, 10), "");
  assert.equal(cleanText("abcdef", 3), "abc");
});

test("CRM payload: stage, note, contact, course and amount; no invented fields", () => {
  const base = buildPriorityHoldCratioBase({
    name: "Asha Testing", email: "a@b.com", phone10: "9000000123", locality: "HSR Layout", amountPaid: 1000,
    note: "NOTE", course: { name: "Beginner course", price: 6500, totalLessons: 10 }, hasFourWheelerDl: true,
  });
  assert.equal(base.leadStage, "DP Paid - Classes");
  assert.equal(CRATIO_LEAD_STAGE, "DP Paid - Classes");
  assert.equal(base.additionalNotes, "NOTE");
  assert.equal(base.phone, "919000000123");
  assert.equal(base.courseFee, "6500");
  assert.equal(base.courseTenure, "10 Hours");
  assert.equal(base.fourWheelerDl, "yes");
  assert.equal(base.serviceType, "4W learning");
  assert.equal(base.amountPaid, "1000");
  assert.equal(base.refundAmount, "");
  for (const v of Object.values(base)) assert.equal(typeof v, "string");
  assert.equal("leadOwner" in base, false, "the lead owner is the team's decision, not ours");
  assert.equal("expectedRevenue" in base, false);
  const unknownDl = buildPriorityHoldCratioBase({ name: "", email: "", phone10: "9000000123", locality: "", amountPaid: 1000, note: "", course: { name: "", price: null, totalLessons: null }, hasFourWheelerDl: null });
  assert.equal(unknownDl.fourWheelerDl, "");
  assert.equal(unknownDl.courseFee, "");
});

// ───────────────────────── handler ─────────────────────────

function world({ priorityHold, flow = { payment_mode: "test" }, cratioUrl = "", razorpay = {} } = {}) {
  const settingsRows = [];
  if (priorityHold !== null) settingsRows.push({ key: "priority_hold", value: priorityHold ?? { enabled: true, amount: 1000, cratio_enabled: false } });
  if (flow) settingsRows.push({ key: "booking_flow", value: flow });
  const db = createFakeFunnelDb({
    app_settings: settingsRows,
    lead_sessions: [
      { id: "aaaaaaaa-0000-4000-8000-000000000001", client_session_id: SESSION, lead_id: LEAD },
      { id: "aaaaaaaa-0000-4000-8000-000000000002", client_session_id: OTHER_SESSION, lead_id: null },
    ],
    funnel_leads: [{ id: LEAD, phone_normalized: "9000000123", name: "Asha Testing", email: "asha@example.com", locality: "HSR Layout" }],
    Courses: [{ id: COURSE, code: "BEG", name: "Beginner course", price: 6500, total_lessons: 10, enabled: true }],
  });
  const fetchCalls = [];
  const env = { CRATIO_WEBHOOK_URL: cratioUrl, ...razorpay.env };
  const fetchFn = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    if (String(url).includes("api.razorpay.com/v1/orders") && init?.method === "POST") {
      return { ok: true, status: 200, json: async () => ({ id: razorpay.orderId ?? "order_live_1" }) };
    }
    if (String(url).includes("api.razorpay.com/v1/orders/")) {
      return { ok: true, status: 200, json: async () => ({ amount: razorpay.orderAmount ?? 100000, currency: "INR" }) };
    }
    return { ok: razorpay.cratioOk !== false, status: razorpay.cratioOk === false ? 500 : 200, json: async () => ({}) };
  };
  const deps = { client: db.client, fetchFn, env: (n) => env[n] ?? "", userAgent: "test" };
  const call = (body) => handlePriorityHold(body, deps);
  return { db, call, fetchCalls, env };
}

const save = (over = {}) => ({
  action: "save_preferences",
  client_session_id: SESSION,
  course_id: COURSE,
  preferences: { slots: [THU_EVENING] },
  attempted: { start_date: "2026-12-05", times: ["10:00", "11:00"] },
  locality: "HSR Layout, Bengaluru",
  has_a_DL: true,
  ...over,
});

const rejects = (promise, code) =>
  assert.rejects(promise, (e) => (code ? e.code === code : true));

const events = (db, name) => db.tables.lead_events.filter((e) => e.event_name === name);

test("config reports off by default and never leaks anything else", async () => {
  const w = world({ priorityHold: null, flow: null });
  const out = await w.call({ action: "config" });
  assert.deepEqual(out, { enabled: false, amount: 1000, paymentMode: "live" }); // no flow row -> fail closed to live
});

test("while the feature is off, every action is refused and nothing is written", async () => {
  const w = world({ priorityHold: { enabled: false } });
  await rejects(w.call(save()), "feature_disabled");
  assert.equal(w.db.tables.funnel_priority_holds.length, 0);
});

test("preferences need a captured lead (same rule as slot holds)", async () => {
  const w = world();
  await rejects(w.call(save({ client_session_id: OTHER_SESSION })), "lead_required");
  assert.equal(w.db.tables.funnel_priority_holds.length, 0);
});

test("saving preferences stores the request, one row per chosen slot, and logs the supply gap", async () => {
  const w = world();
  const out = await w.call(save({ amount: 1, price: 1 })); // a forged amount in the body is ignored
  assert.equal(out.status, "preferences_saved");
  assert.equal(out.amount, 1000);
  assert.equal(out.summary, "Thu 3 PM - 6 PM");
  const [hold] = w.db.tables.funnel_priority_holds;
  assert.equal(hold.status, "preferences_saved");
  assert.equal(Number(hold.amount), 1000);
  assert.equal(hold.phone_normalized, "9000000123");
  assert.equal(hold.attempted_times, "10:00,11:00");
  assert.equal(hold.attempted_start_date, "2026-12-05");
  assert.equal(hold.has_four_wheeler_dl, true);
  assert.equal(hold.locality, "HSR Layout, Bengaluru");
  assert.deepEqual(w.db.tables.funnel_priority_hold_preferences.map((p) => [p.day_of_week, p.time_slot]), [[4, "15-18"]]);
  const gap = events(w.db, "supply_gap_logged");
  assert.equal(gap.length, 1);
  assert.equal(gap[0].properties.cause, "customer_no_preferred_slot");
  assert.equal(gap[0].properties.supply_kind, "customer_declared");
  assert.equal(gap[0].properties.requested_window, "Thu 3 PM - 6 PM");
  assert.equal(w.fetchCalls.length, 0, "saving preferences sends nothing anywhere");
});

test("flexible stores all 42 offered slots and is flagged flexible", async () => {
  const w = world();
  await w.call(save({ preferences: { flexible: true } }));
  assert.equal(w.db.tables.funnel_priority_hold_preferences.length, 42);
  assert.equal(w.db.tables.funnel_priority_holds[0].flexible, true);
});

test("re-submitting replaces the open request: no duplicate request, preferences replaced", async () => {
  const w = world();
  const a = await w.call(save());
  const b = await w.call(save({ preferences: { slots: [{ day: 6, timeSlot: "9-12" }, { day: 0, timeSlot: "9-12" }] } }));
  assert.equal(b.priorityHoldId, a.priorityHoldId);
  assert.equal(w.db.tables.funnel_priority_holds.length, 1);
  assert.deepEqual(w.db.tables.funnel_priority_hold_preferences.map((p) => p.day_of_week).sort(), [0, 6]);
});

test("invalid preferences and a missing course are refused before anything is written", async () => {
  const w = world();
  await rejects(w.call(save({ preferences: { slots: [] } })), "validation_error");
  await rejects(w.call(save({ course_id: "not-a-uuid" })), "validation_error");
  await rejects(w.call(save({ course_id: "00000000-0000-4000-8000-0000000000ff" })), "course_not_found");
  assert.equal(w.db.tables.funnel_priority_holds.length, 0);
});

test("create_order (test mode): the SERVER sets the amount, moves to payment_pending, logs the initiation, and a retry re-uses the order", async () => {
  const w = world();
  const { priorityHoldId } = await w.call(save());
  const o1 = await w.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: priorityHoldId, amount: 1 });
  assert.equal(o1.amount, 1000);
  assert.equal(o1.mode, "test");
  assert.match(o1.orderId, /^order_test_/);
  assert.equal(o1.key, "");
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
  const o2 = await w.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: priorityHoldId });
  assert.equal(o2.orderId, o1.orderId);
  assert.equal(events(w.db, "priority_hold_initiated").length, 1);
  assert.equal(w.fetchCalls.length, 0);
});

test("create_order (live): needs real keys; the Razorpay order is for exactly the server amount", async () => {
  const noKeys = world({ flow: { payment_mode: "live" } });
  const a = await noKeys.call(save());
  await rejects(noKeys.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: a.priorityHoldId }), "payment_not_configured");

  const w = world({ flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_live_x", RAZORPAY_KEY_SECRET: "secret" }, orderId: "order_live_77" } });
  const { priorityHoldId } = await w.call(save());
  const out = await w.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: priorityHoldId, amount: 1 });
  assert.equal(out.orderId, "order_live_77");
  assert.equal(out.key, "rzp_live_x");
  const post = w.fetchCalls.find((c) => c.init?.method === "POST");
  const sent = JSON.parse(post.init.body);
  assert.equal(sent.amount, 100000); // Rs 1,000 in paise, not the forged 1
  assert.equal(sent.currency, "INR");
  assert.equal(sent.notes.priority_hold_id, priorityHoldId);
});

async function paidSetup(opts) {
  const w = world(opts);
  const { priorityHoldId } = await w.call(save());
  const order = await w.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: priorityHoldId });
  return { w, priorityHoldId, order };
}

test("confirm (test mode): marks paid once, logs it, and creates NO CRM lead while the CRM switch is off", async () => {
  const { w, priorityHoldId, order } = await paidSetup();
  const body = { action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "test_signature" };
  assert.deepEqual(await w.call(body), { paid: true });
  const [hold] = w.db.tables.funnel_priority_holds;
  assert.equal(hold.status, "paid");
  assert.equal(hold.gateway_payment_id, "pay_test_1");
  assert.ok(hold.paid_at);
  assert.equal(hold.cratio_sync_status, null);
  assert.equal(events(w.db, "priority_hold_paid").length, 1);
  assert.equal(w.fetchCalls.length, 0, "CRM switch off: nothing is sent");
  // a second confirm is harmless
  assert.deepEqual(await w.call(body), { paid: true, alreadyPaid: true });
  assert.equal(events(w.db, "priority_hold_paid").length, 1);
});

test("confirm refuses a payment for a different order, or before an order exists", async () => {
  const w0 = world();
  const { priorityHoldId: early } = await w0.call(save());
  await rejects(w0.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: early, razorpay_order_id: "order_x", razorpay_payment_id: "p", razorpay_signature: "s" }), "not_open");

  const { w, priorityHoldId } = await paidSetup();
  await rejects(w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: "order_someone_elses", razorpay_payment_id: "p", razorpay_signature: "s" }), "payment_verification_failed");
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
});

test("another session can neither see, pay nor confirm someone else's request", async () => {
  const { w, priorityHoldId, order } = await paidSetup();
  for (const action of ["create_order", "confirm", "decline"]) {
    await rejects(w.call({ action, client_session_id: OTHER_SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "p", razorpay_signature: "s" }), "not_found");
  }
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
});

const sign = (orderId, paymentId, secret) => createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");

test("confirm (live): a bad signature is refused; a good one with the right amount pays", async () => {
  const opts = { flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "k", RAZORPAY_KEY_SECRET: "s3cret" }, orderId: "order_live_9", orderAmount: 100000 } };
  const { w, priorityHoldId } = await paidSetup(opts);
  const base = { action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: "order_live_9", razorpay_payment_id: "pay_live_9" };
  await rejects(w.call({ ...base, razorpay_signature: "test_signature" }), "payment_verification_failed");
  await rejects(w.call({ ...base, razorpay_signature: sign("order_live_9", "pay_live_9", "wrong") }), "payment_verification_failed");
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
  assert.deepEqual(await w.call({ ...base, razorpay_signature: sign("order_live_9", "pay_live_9", "s3cret") }), { paid: true });
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "paid");
});

test("confirm (live): the gateway order amount must match, or it is refused", async () => {
  const opts = { flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "k", RAZORPAY_KEY_SECRET: "s3cret" }, orderId: "order_live_9", orderAmount: 100 } };
  const { w, priorityHoldId } = await paidSetup(opts);
  await rejects(
    w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: "order_live_9", razorpay_payment_id: "pay_live_9", razorpay_signature: sign("order_live_9", "pay_live_9", "s3cret") }),
    "payment_verification_failed",
  );
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
});

test("a test-mode order can never be 'paid' once the site is live (no forged test approval)", async () => {
  const { w, priorityHoldId, order } = await paidSetup(); // created in test mode
  // the site then goes live
  w.db.tables.app_settings.find((r) => r.key === "booking_flow").value.payment_mode = "live";
  w.env.RAZORPAY_KEY_ID = "k";
  w.env.RAZORPAY_KEY_SECRET = "s3cret";
  await rejects(
    w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "test_signature" }),
    "payment_verification_failed",
  );
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "payment_pending");
});

test("CRM switch ON: exactly one lead, stage 'DP Paid - Classes', preferences in the additional note", async () => {
  const { w, priorityHoldId, order } = await paidSetup({ priorityHold: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook" });
  const body = { action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "x" };
  await w.call(body);
  await w.call(body); // double confirm
  const posts = w.fetchCalls.filter((c) => c.url === "https://crm.example/hook");
  assert.equal(posts.length, 1, "one CRM lead, however many times confirm runs");
  const payload = JSON.parse(posts[0].init.body);
  assert.equal(payload.leadStage, "DP Paid - Classes");
  assert.match(payload.additionalNotes, /Want classes at: Thu 3 PM - 6 PM/);
  assert.match(payload.additionalNotes, /Paid Rs 1,000/);
  assert.match(payload.additionalNotes, /Tried on website: start 2026-12-05, 10:00, 11:00/);
  assert.equal(payload.name, "Asha Testing");
  assert.equal(payload.phone, "919000000123");
  assert.equal(payload.email, "asha@example.com");
  assert.equal(payload.fourWheelerDl, "yes");
  assert.equal(payload.courseFee, "6500");
  assert.equal(payload.customerLocation, "HSR Layout, Bengaluru");
  assert.ok(payload.timestamp);
  const hold = w.db.tables.funnel_priority_holds[0];
  assert.equal(hold.cratio_sync_status, "sent");
  assert.equal(hold.cratio_note, payload.additionalNotes);
});

test("CRM switch ON but no webhook configured: payment still recorded, nothing sent", async () => {
  const { w, priorityHoldId, order } = await paidSetup({ priorityHold: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "" });
  await w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "p", razorpay_signature: "x" });
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "paid");
  assert.equal(w.fetchCalls.length, 0);
});

test("a failing CRM never loses the payment; the failure is visible on the row", async () => {
  const { w, priorityHoldId, order } = await paidSetup({ priorityHold: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook", razorpay: { cratioOk: false } });
  const out = await w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "p", razorpay_signature: "x" });
  assert.deepEqual(out, { paid: true });
  const hold = w.db.tables.funnel_priority_holds[0];
  assert.equal(hold.status, "paid");
  assert.equal(hold.cratio_sync_status, "failed");
});

test("declining records it, logs it, and a new request can be started afterwards", async () => {
  const w = world();
  const { priorityHoldId } = await w.call(save());
  assert.deepEqual(await w.call({ action: "decline", client_session_id: SESSION, priority_hold_id: priorityHoldId }), { status: "declined" });
  assert.equal(events(w.db, "priority_hold_declined").length, 1);
  assert.deepEqual(await w.call({ action: "decline", client_session_id: SESSION, priority_hold_id: priorityHoldId }), { status: "declined" });
  assert.equal(events(w.db, "priority_hold_declined").length, 1, "declining twice logs once");
  const again = await w.call(save());
  assert.notEqual(again.priorityHoldId, priorityHoldId);
  assert.equal(w.db.tables.funnel_priority_holds.length, 2);
  // the declined request's preferences stay: they are still a demand signal
  assert.ok(w.db.tables.funnel_priority_hold_preferences.length >= 2);
});

test("once paid, saving again returns the paid request and creates nothing new", async () => {
  const { w, priorityHoldId, order } = await paidSetup();
  await w.call({ action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "p", razorpay_signature: "x" });
  const again = await w.call(save());
  assert.deepEqual(again, { status: "paid", priorityHoldId });
  assert.equal(w.db.tables.funnel_priority_holds.length, 1);
});

test("the lead moves through the PRD states: supply_blocked, priority_hold", async () => {
  const w = world();
  await w.call(save());
  const hold = w.db.tables.funnel_priority_holds[0];
  await w.call({ action: "create_order", client_session_id: SESSION, priority_hold_id: hold.id });
  const names = w.db.tables.lead_events.map((e) => e.event_name);
  assert.ok(names.includes("supply_gap_logged"));
  assert.ok(names.includes("priority_hold_initiated"));
});

test("unknown actions are refused", async () => {
  const w = world();
  await rejects(w.call({ action: "refund_everything", client_session_id: SESSION }), "validation_error");
});

test("two confirms racing: exactly one wins, one payment event, one CRM lead", async () => {
  const { w, priorityHoldId, order } = await paidSetup({ priorityHold: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook" });
  const body = { action: "confirm", client_session_id: SESSION, priority_hold_id: priorityHoldId, razorpay_order_id: order.orderId, razorpay_payment_id: "pay_race", razorpay_signature: "x" };
  const results = await Promise.all([w.call(body), w.call(body), w.call(body)]);
  assert.equal(results.filter((r) => r.alreadyPaid !== true).length, 1, "exactly one request completes the payment");
  assert.equal(events(w.db, "priority_hold_paid").length, 1);
  assert.equal(w.fetchCalls.filter((c) => c.url === "https://crm.example/hook").length, 1);
  assert.equal(w.db.tables.funnel_priority_holds[0].status, "paid");
});

test("5 AM - 6 AM is no longer offered; an older browser that still sends it is not rejected", () => {
  assert.ok(!TIME_SLOTS.includes("5-6"));
  const got = normalizePreferences({ slots: [{ day: 1, timeSlot: "5-6" }, { day: 1, timeSlot: "6-9" }] });
  assert.equal(got.ok, true);
  assert.deepEqual(got.value.slots, [{ day: 1, timeSlot: "6-9" }], "the 5-6 cell is dropped");
  assert.equal(normalizePreferences({ slots: [{ day: 1, timeSlot: "5-6" }] }).ok, false, "nothing left to schedule");
});
