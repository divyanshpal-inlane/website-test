// Phase 4 DP flow against the database double: both triggers, the shortage records, preferences, the Rs 1,000 payment
// (success, cancel, failure, duplicates, races, signatures) and the CRM lead (one lead, retries, failures).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { handleDp } from "../_shared/dpHandler.ts";
import { detectAssignmentShortage, detectLocationShortage } from "../_shared/dpTriggers.ts";
import { MAX_OPEN_PER_SESSION, recordShortage } from "../_shared/dpStore.ts";
import { addDaysISO, istTodayISO } from "../_shared/validation.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S_NOLEAD = "33333333-3333-4333-8333-333333333333";
const LEAD = "99999999-9999-4999-8999-999999999999";
const COURSE = "f60e5fdb-787a-4b40-844d-4e66416a6c8f";
const COURSE2 = "e129f667-0510-4f07-9847-edb58356dc74";
const START = addDaysISO(istTodayISO(), 20);

const square = (n, s, w, e) => [{ lat: s, lng: w }, { lat: s, lng: e }, { lat: n, lng: e }, { lat: n, lng: w }, { lat: s, lng: w }];
// white zone around (12.95, 77.60); a pocket of 12.96-12.97 is excluded
const ZONES = [
  { kind: "serviceable", coordinates: square(13.0, 12.9, 77.55, 77.65) },
  { kind: "excluded", coordinates: square(12.97, 12.96, 77.58, 77.62) },
];
const IN_ZONE = { lat: 12.93, lng: 77.6 };
const OUTSIDE = { lat: 13.2, lng: 77.6 };
const POCKET = { lat: 12.965, lng: 77.6 };

function world({ dp = { enabled: true, amount: 1000, cratio_enabled: false }, flow = { payment_mode: "test" }, zones = ZONES, cratioUrl = "", razorpay = {} } = {}) {
  const settings = [];
  if (dp !== null) settings.push({ key: "priority_hold", value: { no_licence_amount: 2500, ...dp } });
  if (flow) settings.push({ key: "booking_flow", value: flow });
  const db = createFakeFunnelDb({
    app_settings: settings,
    service_area_zones: zones,
    course_addons: [],
    booking_addons: [
      { id: "ll-addon", code: "rto_4w_ll", name: "4W LL", price: 1700, active: true, vehicle_type: "4W", service_category: "LEARNING_LICENSE" },
      { id: "bundle-addon", code: "rto_4w_ll_dl", name: "4W LL + DL", price: 4000, active: true, vehicle_type: "4W", service_category: "LL_TO_DL", bundles_ll: true },
    ],
    lead_sessions: [
      { id: "aaaaaaaa-0000-4000-8000-000000000001", client_session_id: S1, lead_id: LEAD },
      { id: "aaaaaaaa-0000-4000-8000-000000000002", client_session_id: S2, lead_id: null },
      { id: "aaaaaaaa-0000-4000-8000-000000000003", client_session_id: S_NOLEAD, lead_id: null },
    ],
    funnel_leads: [{ id: LEAD, phone_normalized: "9916973137", name: "Dhivya Ganesh", email: "dhivyamsc@gmail.com", locality: "Kasavanahalli", utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "Manual Targeted", utm_content: "c1", gclid: "g1" }],
    Courses: [
      { id: COURSE, code: "BEG", name: "Beginner course- License No", price: 5800, total_lessons: 10, enabled: true },
      { id: COURSE2, code: "FLY", name: "Mini Course - Flyover", price: 2000, total_lessons: 2, enabled: true },
    ],
  });
  const fetchCalls = [];
  const env = { CRATIO_WEBHOOK_URL: cratioUrl, ...(razorpay.env ?? {}) };
  const fetchFn = async (url, init) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (u.includes("api.razorpay.com/v1/orders") && init?.method === "POST") return { ok: true, status: 200, json: async () => ({ id: razorpay.orderId ?? "order_live_1" }), text: async () => "" };
    if (u.includes("api.razorpay.com/v1/orders?") ) return { ok: true, status: 200, json: async () => ({ items: razorpay.receiptOrders ?? [] }), text: async () => "" };
    if (u.includes("/payments") && u.includes("api.razorpay.com/v1/orders/")) return { ok: true, status: 200, json: async () => ({ items: razorpay.orderPayments ?? [] }), text: async () => "" };
    if (u.includes("api.razorpay.com/v1/orders/")) return { ok: true, status: 200, json: async () => ({ id: razorpay.orderId ?? "order_live_1", amount: razorpay.orderAmount ?? 100000, currency: "INR", status: razorpay.orderStatus ?? "paid" }), text: async () => "" };
    if (u.includes("api.razorpay.com/v1/payments/")) {
      return { ok: true, status: 200, json: async () => ({ id: "pay_live_1", order_id: razorpay.payOrderId ?? razorpay.orderId ?? "order_live_1", amount: razorpay.payAmount ?? 100000, currency: "INR", status: razorpay.payStatus ?? "captured", method: "upi", vpa: "x@upi" }), text: async () => "" };
    }
    // the CRM webhook
    if (razorpay.cratioStatus && razorpay.cratioStatus >= 400) return { ok: false, status: razorpay.cratioStatus, text: async () => "boom" };
    return { ok: true, status: 200, text: async () => razorpay.cratioBody ?? '{"lead_id": 176625}' };
  };
  const deps = { client: db.client, fetchFn, env: (n) => env[n] ?? "", userAgent: "test", now: () => new Date("2026-11-29T09:00:00.000Z") };
  return { db, deps, env, fetchFns: fetchCalls, call: (b) => handleDp(b, deps), cratioPosts: () => fetchCalls.filter((c) => c.url === cratioUrl && cratioUrl) };
}

const gap = (w, over = {}) => ({ client: w.db.client, failureReason: "INSUFFICIENT_SLOTS", failureDetail: { required: 10, bestPreferredDaysFirstMonth: 3 }, sessionId: S1, userAgent: "t",
  location: { label: "HSR Layout", areaId: "a1", areaName: "HSR Layout", latitude: 12.9056, longitude: 77.6431 },
  course: { id: COURSE, name: "Beginner course- License No", price: 5800, lessons: 10 },
  availability: { startDate: "2026-12-05", preferredTimes: ["10:00", "11:00"] }, licence: { hasFourWheelerDl: true },
  instructors: [{ id: "i1", name: "Siddeshwara CS" }, { id: "i2", name: "Another" }], ...over });
const notServiceable = { serviceable: false, eligibleInstructorCount: 0, zoneInstructorIds: [] };
const loc = (w, p, over = {}) => ({ client: w.db.client, lat: p.lat, lng: p.lng, result: notServiceable, sessionId: S1, locationLabel: "Kasavanahalli", userAgent: "t", ...over });
const prefsBody = (over = {}) => ({ startDate: START, flexible: false, windows: [{ days: [], start: "08:00", end: "09:00" }, { days: [], start: "09:00", end: "10:00" }, { days: ["mon"], start: "16:00", end: "17:00" }], transmission: "manual", hasCar: true, notes: "after 6pm calls", ...over });
const shortages = (w) => w.db.tables.funnel_instructor_shortages;
const events = (w, name) => w.db.tables.lead_events.filter((e) => e.event_name === name);
const rejects = (p, code) => assert.rejects(p, (e) => (code ? e.code === code : true));

// ───────────────────────── trigger A: no active instructor in the white zone ─────────────────────────

test("Case A: inside the white zone with no active instructor creates one shortage record with everything we know", async () => {
  const w = world();
  const out = await detectLocationShortage(loc(w, IN_ZONE));
  assert.equal(out.whiteZone, true);
  assert.equal(out.dp.reason, "NO_ACTIVE_INSTRUCTOR");
  assert.equal(out.dp.amount, 1000);
  assert.match(out.dp.message, /don't have an active instructor available in your area.*₹1,000 down payment/);
  const [r] = shortages(w);
  assert.equal(r.shortage_reason, "NO_ACTIVE_INSTRUCTOR");
  assert.equal(r.id, out.dp.shortageId);
  assert.equal(r.client_session_id, S1);
  assert.equal(r.lead_id, LEAD);
  assert.deepEqual([r.contact_name, r.contact_email, r.phone_normalized], ["Dhivya Ganesh", "dhivyamsc@gmail.com", "9916973137"]);
  assert.equal(r.location_label, "Kasavanahalli");
  assert.deepEqual([Number(r.latitude), Number(r.longitude)], [12.93, 77.6]);
  assert.deepEqual(r.zone_check, { inWhiteZone: true, serviceable: false, eligibleInstructorCount: 0 });
  assert.equal(r.eligible_instructor_count, 0);
  assert.deepEqual(r.instructors, []);
  assert.equal(r.algorithm_flag, null);
  assert.equal(Number(r.dp_amount), 1000);
  assert.deepEqual([r.payment_status, r.cratio_status, r.status, r.occurrences], ["not_started", "not_attempted", "open", 1]);
  const ev = events(w, "supply_gap_logged");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].properties.cause, "no_active_instructor");
});

test("Case A: recorded even when the customer has no lead yet (the lead is linked later)", async () => {
  const w = world();
  await detectLocationShortage(loc(w, IN_ZONE, { sessionId: S_NOLEAD }));
  assert.equal(shortages(w).length, 1);
  assert.equal(shortages(w)[0].lead_id, null);
});

test("Case A: the record is kept when the DP flow is off, but no offer is made to the customer", async () => {
  const w = world({ dp: { enabled: false } });
  const out = await detectLocationShortage(loc(w, IN_ZONE));
  assert.equal(out.dp, null);
  assert.equal(shortages(w).length, 1);
  const none = world({ dp: null });
  assert.equal((await detectLocationShortage(loc(none, IN_ZONE))).dp, null);
});

test("no false DP: outside the white zone, inside an excluded pocket, or a serviceable point create nothing", async () => {
  const w = world();
  assert.deepEqual(await detectLocationShortage(loc(w, OUTSIDE)), { whiteZone: false, dp: null });
  assert.deepEqual(await detectLocationShortage(loc(w, POCKET)), { whiteZone: false, dp: null });
  assert.deepEqual(await detectLocationShortage(loc(w, IN_ZONE, { result: { serviceable: true, eligibleInstructorCount: 2, zoneInstructorIds: ["i1"] } })), { whiteZone: null, dp: null });
  assert.equal(shortages(w).length, 0);
  assert.equal(events(w, "supply_gap_logged").length, 0);
});

test("no false DP: an unreadable or empty white zone is 'unknown' and never a trigger", async () => {
  const broken = world();
  delete broken.db.tables.service_area_zones; // the double answers like a failed query
  assert.deepEqual(await detectLocationShortage(loc(broken, IN_ZONE)), { whiteZone: null, dp: null });
  const empty = world({ zones: [] });
  assert.deepEqual(await detectLocationShortage(loc(empty, IN_ZONE)), { whiteZone: null, dp: null });
  assert.equal(shortages(broken).length + shortages(empty).length, 0);
});

test("Case A: retrying the same request does not duplicate; a re-pin 80 m away is the same place; another place is separate", async () => {
  const w = world();
  const a = await detectLocationShortage(loc(w, IN_ZONE));
  const b = await detectLocationShortage(loc(w, IN_ZONE));
  const near = await detectLocationShortage(loc(w, { lat: IN_ZONE.lat + 0.0007, lng: IN_ZONE.lng })); // ~78 m
  assert.equal(a.dp.shortageId, b.dp.shortageId);
  assert.equal(a.dp.shortageId, near.dp.shortageId);
  assert.equal(shortages(w).length, 1);
  assert.equal(shortages(w)[0].occurrences, 3);
  assert.equal(events(w, "supply_gap_logged").length, 1, "one event per record, not per retry");
  const far = await detectLocationShortage(loc(w, { lat: 12.99, lng: 77.62 }));
  assert.notEqual(far.dp.shortageId, a.dp.shortageId);
  assert.equal(shortages(w).length, 2);
});

test("a different customer session is a separate record", async () => {
  const w = world();
  await detectLocationShortage(loc(w, IN_ZONE));
  await detectLocationShortage(loc(w, IN_ZONE, { sessionId: S2 }));
  assert.equal(shortages(w).length, 2);
});

// ───────────────────────── trigger B: the complete course cannot be assigned ─────────────────────────

test("Case B: scheduler ok=false (INSUFFICIENT_SLOTS) records the failure flag, the instructors and the original request", async () => {
  const w = world();
  const dp = await detectAssignmentShortage(gap(w));
  assert.equal(dp.reason, "COURSE_ASSIGNMENT_FAILED");
  assert.match(dp.message, /cannot assign an instructor for your complete course schedule.*₹1,000 down payment/);
  const [r] = shortages(w);
  assert.equal(r.shortage_reason, "COURSE_ASSIGNMENT_FAILED");
  assert.equal(r.algorithm_flag, "scheduler.ok=false:INSUFFICIENT_SLOTS");
  assert.deepEqual(r.algorithm_result, { ok: false, reason: "INSUFFICIENT_SLOTS", detail: { required: 10, bestPreferredDaysFirstMonth: 3 } });
  assert.equal(r.eligible_instructor_count, 2);
  assert.deepEqual(r.instructors, [{ id: "i1", name: "Siddeshwara CS" }, { id: "i2", name: "Another" }]);
  assert.deepEqual(r.availability_requirements, { startDate: "2026-12-05", preferredTimes: ["10:00", "11:00"] });
  assert.deepEqual([r.course_id, r.course_name, Number(r.course_price), r.course_lessons], [COURSE, "Beginner course- License No", 5800, 10]);
  assert.deepEqual([r.area_id, r.area_name, Number(r.latitude), Number(r.longitude)], ["a1", "HSR Layout", 12.9056, 77.6431]);
  assert.deepEqual(r.zone_check, { inWhiteZone: true, serviceable: true, eligibleInstructorCount: 2 });
  assert.equal(events(w, "supply_gap_logged")[0].properties.cause, "course_assignment_failed");
  const w2 = world();
  assert.equal((await detectAssignmentShortage(gap(w2, { failureReason: "NO_AVAILABILITY" }))).reason, "COURSE_ASSIGNMENT_FAILED");
});

test("no false DP: contention, already assigned, invalid input, no-instructor-in-plan and errors create nothing", async () => {
  const w = world();
  for (const failureReason of ["CONTENTION", "ALREADY_ASSIGNED", "INVALID_REQUEST", "NO_INSTRUCTOR", "CONFIRM_FAILED", undefined, null]) {
    assert.equal(await detectAssignmentShortage(gap(w, { failureReason })), null);
  }
  assert.equal(shortages(w).length, 0);
});

test("Case B: retries collapse per course; another course is a separate record; the record survives payment (history kept)", async () => {
  const w = world();
  const a = await detectAssignmentShortage(gap(w));
  const b = await detectAssignmentShortage(gap(w, { availability: { startDate: "2026-12-09", preferredTimes: ["12:00"] } }));
  assert.equal(a.shortageId, b.shortageId);
  assert.equal(shortages(w)[0].occurrences, 2);
  assert.deepEqual(shortages(w)[0].availability_requirements, { startDate: "2026-12-09", preferredTimes: ["12:00"] }, "the latest request is kept on the record");
  const other = await detectAssignmentShortage(gap(w, { course: { id: COURSE2, name: "Mini Course - Flyover", price: 2000, lessons: 2 } }));
  assert.notEqual(other.shortageId, a.shortageId);
  // the first record is closed (paid); a genuinely new request creates a NEW record and leaves the old one untouched
  shortages(w).find((r) => r.id === a.shortageId).status = "paid";
  shortages(w).find((r) => r.id === a.shortageId).payment_status = "paid";
  const again = await detectAssignmentShortage(gap(w));
  assert.notEqual(again.shortageId, a.shortageId);
  assert.equal(shortages(w).length, 3);
  assert.equal(shortages(w).find((r) => r.id === a.shortageId).status, "paid");
});

test("recording is guarded: one session cannot open an unlimited number of records, and a failure never throws", async () => {
  const w = world();
  for (let i = 0; i < MAX_OPEN_PER_SESSION + 5; i++) await detectLocationShortage(loc(w, { lat: 12.9 + i * 0.004, lng: 77.55 + i * 0.001 }));
  assert.equal(shortages(w).filter((r) => r.client_session_id === S1).length, MAX_OPEN_PER_SESSION);
  const boom = { from() { throw new Error("db down"); } };
  assert.equal(await recordShortage({ client: boom, sessionId: S1, reason: "NO_ACTIVE_INSTRUCTOR", dpAmount: 1000, location: { latitude: 1, longitude: 2 } }), null);
  assert.equal(await recordShortage({ client: w.db.client, sessionId: "not-a-uuid", reason: "NO_ACTIVE_INSTRUCTOR", dpAmount: 1000 }), null);
});

// ───────────────────────── the DP handler ─────────────────────────

async function started(opts) {
  const w = world(opts);
  const dp = await detectAssignmentShortage(gap(w));
  return { w, id: dp.shortageId };
}
const base = (id, extra = {}) => ({ client_session_id: S1, shortage_id: id, ...extra });
const save = (id, extra = {}) => base(id, { action: "save_preferences", preferences: prefsBody(), licence: { hasFourWheelerDl: true, twoWheelerLicenseState: "none" }, locality: "Kasavanahalli", ...extra });

test("config reports the amount from settings; the whole flow is refused while OFF", async () => {
  const w = world({ dp: { enabled: false, amount: 1200 } });
  assert.deepEqual(await w.call({ action: "config" }), { enabled: false, amount: 1200, noLicenceAmount: 2500, paymentMode: "test" });
  await rejects(w.call({ action: "get", client_session_id: S1, shortage_id: LEAD }), "feature_disabled");
  const off = world({ dp: null, flow: null });
  assert.deepEqual(await off.call({ action: "config" }), { enabled: false, amount: 1000, noLicenceAmount: null, paymentMode: "live" });
});

test("get returns the caller's record with the reason-specific message; another session sees nothing", async () => {
  const { w, id } = await started();
  const g = await w.call({ action: "get", client_session_id: S1, shortage_id: id });
  assert.equal(g.reason, "COURSE_ASSIGNMENT_FAILED");
  assert.equal(g.preferencesSaved, false);
  assert.equal(g.amount, 1000);
  assert.deepEqual(g.course, { id: COURSE, name: "Beginner course- License No", price: 5800, lessons: 10 });
  assert.deepEqual(g.breakdown, { downPayment: 1000, courseFee: 5800, balance: 4800 }, "the payment page numbers come from the server");
  assert.match(g.message, /complete course schedule/);
  await rejects(w.call({ action: "get", client_session_id: S2, shortage_id: id }), "not_found");
});

test("preferences: saved on the record with contact, licence and the course read from the database; refused without a lead", async () => {
  const { w, id } = await started();
  const out = await w.call(save(id, { course_id: COURSE2, price: 1 })); // browser-supplied course/price are ignored: the record already has its course
  assert.equal(out.status, "preferences_saved");
  assert.equal(out.summary, "Any day 8-9 AM or 9-10 AM; Mon 4-5 PM");
  const r = shortages(w)[0];
  assert.equal(r.preferences.startDate, START);
  assert.equal(r.preferences.transmission, "manual");
  assert.equal(r.preferences.notes, "after 6pm calls");
  assert.deepEqual([r.contact_name, r.phone_normalized], ["Dhivya Ganesh", "9916973137"]);
  assert.deepEqual(r.licence, { hasFourWheelerDl: true, twoWheelerLicenseState: "none" });
  assert.equal(r.course_id, COURSE);
  assert.equal(Number(r.course_price), 5800);
  assert.ok(r.preferences_submitted_at);
  // no lead on this session
  const w2 = world();
  const dpNoLead = await detectLocationShortage(loc(w2, IN_ZONE, { sessionId: S2 }));
  await rejects(w2.call({ action: "save_preferences", client_session_id: S2, shortage_id: dpNoLead.dp.shortageId, preferences: prefsBody() }), "lead_required");
  assert.equal(shortages(w2)[0].preferences, null);
});

test("preferences for a no-instructor record pick the course from the courses table (price never from the browser)", async () => {
  const w = world();
  const a = await detectLocationShortage(loc(w, IN_ZONE));
  await w.call(save(a.dp.shortageId, { course_id: COURSE2 }));
  const r = shortages(w)[0];
  assert.deepEqual([r.course_id, r.course_name, Number(r.course_price), r.course_lessons], [COURSE2, "Mini Course - Flyover", 2000, 2]);
  // an unknown course is simply not attached
  const w2 = world();
  const b = await detectLocationShortage(loc(w2, IN_ZONE));
  await w2.call(save(b.dp.shortageId, { course_id: "00000000-0000-4000-8000-0000000000ff" }));
  assert.equal(shortages(w2)[0].course_id, null);
});

test("preferences: invalid input is refused before anything is stored", async () => {
  const { w, id } = await started();
  await rejects(w.call(save(id, { preferences: prefsBody({ startDate: "2020-01-01" }) })), "validation_error");
  await rejects(w.call(save(id, { preferences: prefsBody({ windows: [] }) })), "validation_error");
  await rejects(w.call(save(id, { preferences: prefsBody({ windows: [{ days: [], start: "10:00", end: "09:00" }] }) })), "validation_error");
  assert.equal(shortages(w)[0].preferences, null);
});

test("payment needs the preferences first", async () => {
  const { w, id } = await started();
  await rejects(w.call(base(id, { action: "create_order" })), "preferences_required");
  assert.equal(w.db.tables.funnel_dp_payments.length, 0);
});

test("order (test mode): the SERVER sets Rs 1,000; the ledger row, status and event are written; a retry re-uses the order", async () => {
  const { w, id } = await started();
  await w.call(save(id));
  const o1 = await w.call(base(id, { action: "create_order", amount: 1, currency: "USD" }));
  assert.deepEqual([o1.amount, o1.currency, o1.mode, o1.key], [1000, "INR", "test", ""]);
  assert.match(o1.orderId, /^order_test_/);
  assert.equal(w.db.tables.funnel_dp_payments.length, 1);
  const pay = w.db.tables.funnel_dp_payments[0];
  assert.deepEqual([pay.shortage_id, Number(pay.amount), pay.currency, pay.status, pay.mode, pay.gateway], [id, 1000, "INR", "created", "test", "razorpay"]);
  assert.equal(shortages(w)[0].payment_status, "pending");
  assert.equal(shortages(w)[0].payment_order_id, o1.orderId);
  const o2 = await w.call(base(id, { action: "create_order" }));
  assert.equal(o2.orderId, o1.orderId, "the same order: the customer can never be charged twice for one record");
  assert.equal(w.db.tables.funnel_dp_payments.length, 1);
  assert.equal(events(w, "priority_hold_initiated").length, 1);
  assert.deepEqual(w.db.tables.funnel_dp_payment_events.map((e) => e.event_type), ["order_created"]);
});

test("order (live): needs real keys; the Razorpay order is for exactly the server amount in paise", async () => {
  const none = await started({ flow: { payment_mode: "live" } });
  await none.w.call(save(none.id));
  await rejects(none.w.call(base(none.id, { action: "create_order" })), "payment_not_configured");
  const { w, id } = await started({ flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_live_x", RAZORPAY_KEY_SECRET: "sec" }, orderId: "order_live_7" } });
  await w.call(save(id));
  const out = await w.call(base(id, { action: "create_order", amount: 1 }));
  assert.deepEqual([out.orderId, out.key, out.mode], ["order_live_7", "rzp_live_x", "live"]);
  const post = w.fetchFns.find((c) => c.init?.method === "POST");
  const sent = JSON.parse(post.init.body);
  assert.deepEqual([sent.amount, sent.currency, sent.notes.shortage_id], [100000, "INR", id]);
});

test("changing the configured amount supersedes the old unpaid order and issues a new one", async () => {
  const { w, id } = await started();
  await w.call(save(id));
  const o1 = await w.call(base(id, { action: "create_order" }));
  w.db.tables.app_settings.find((r) => r.key === "priority_hold").value.amount = 1500;
  const o2 = await w.call(base(id, { action: "create_order" }));
  assert.notEqual(o2.orderId, o1.orderId);
  assert.equal(o2.amount, 1500);
  const rows = w.db.tables.funnel_dp_payments;
  assert.deepEqual(rows.map((r) => r.status).sort(), ["created", "superseded"]);
  assert.ok(w.db.tables.funnel_dp_payment_events.some((e) => e.event_type === "order_superseded"));
});

async function readyToPay(opts) {
  const s = await started(opts);
  await s.w.call(save(s.id));
  const order = await s.w.call(base(s.id, { action: "create_order" }));
  const confirm = (extra = {}) => s.w.call(base(s.id, { action: "confirm", razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "test_signature", ...extra }));
  return { ...s, order, confirm };
}

test("payment cancelled: recorded with the reason, the order is kept, and a retry on the same order then succeeds", async () => {
  const { w, id, order, confirm } = await readyToPay();
  const r = await w.call(base(id, { action: "report_payment", outcome: "cancelled", razorpay_order_id: order.orderId, error: { reason: "payment_cancelled" } }));
  assert.deepEqual(r, { ok: true, retryable: true });
  assert.deepEqual([shortages(w)[0].payment_status, shortages(w)[0].status], ["cancelled", "open"]);
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "cancelled");
  assert.equal(w.db.tables.funnel_dp_payments[0].attempts, 1);
  const again = await w.call(base(id, { action: "create_order" }));
  assert.equal(again.orderId, order.orderId);
  assert.equal(shortages(w)[0].payment_status, "pending");
  assert.deepEqual(await confirm(), { paid: true });
  assert.equal(shortages(w)[0].payment_status, "paid");
  assert.equal(w.db.tables.funnel_dp_payments.length, 1, "one order, one payment record, one charge");
  assert.deepEqual(w.db.tables.funnel_dp_payment_events.map((e) => e.event_type), ["order_created", "checkout_cancelled", "payment_captured"]);
});

test("payment failed: the gateway's code and description are stored; the customer can retry; the record stays open", async () => {
  const { w, id, order } = await readyToPay();
  await w.call(base(id, { action: "report_payment", outcome: "failed", razorpay_order_id: order.orderId, error: { code: "BAD_REQUEST_ERROR", description: "Payment failed: card declined", reason: "payment_failed", payment_id: "pay_x1" } }));
  const p = w.db.tables.funnel_dp_payments[0];
  assert.deepEqual([p.status, p.failure_code, p.failure_description, p.failure_reason], ["failed", "BAD_REQUEST_ERROR", "Payment failed: card declined", "payment_failed"]);
  assert.deepEqual([shortages(w)[0].payment_status, shortages(w)[0].status], ["failed", "open"]);
  assert.equal(events(w, "priority_hold_paid").length, 0);
  assert.equal((await w.call(base(id, { action: "create_order" }))).orderId, order.orderId);
});

test("a late or duplicate cancel/failure report never downgrades a payment that already went through", async () => {
  const { w, id, order, confirm } = await readyToPay();
  await confirm();
  const r = await w.call(base(id, { action: "report_payment", outcome: "failed", razorpay_order_id: order.orderId, error: { code: "X" } }));
  assert.deepEqual(r, { ok: true, ignored: true });
  assert.equal(shortages(w)[0].payment_status, "paid");
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "captured");
  await rejects(w.call(base(id, { action: "report_payment", outcome: "failed", razorpay_order_id: "order_unknown" })), "not_found");
  await rejects(w.call(base(id, { action: "report_payment", outcome: "exploded", razorpay_order_id: order.orderId })), "validation_error");
});

test("successful payment: the record is paid once, the payment id and details are stored, the event is logged, the CRM lead stays off by default", async () => {
  const { w, id, order, confirm } = await readyToPay();
  assert.deepEqual(await confirm(), { paid: true });
  const r = shortages(w)[0];
  assert.deepEqual([r.payment_status, r.status, r.payment_id, r.payment_order_id], ["paid", "paid", "pay_test_1", order.orderId]);
  assert.equal(r.paid_at, "2026-11-29T09:00:00.000Z");
  const p = w.db.tables.funnel_dp_payments[0];
  assert.deepEqual([p.status, p.payment_id, Number(p.amount), p.currency, p.mode, p.paid_at], ["captured", "pay_test_1", 1000, "INR", "test", "2026-11-29T09:00:00.000Z"]);
  assert.equal(events(w, "priority_hold_paid").length, 1);
  assert.equal(r.cratio_status, "disabled");
  assert.equal(w.fetchFns.length, 0, "CRM switch off: nothing is sent anywhere");
});

test("a payment for another order, before an order exists, or before preferences is refused; nothing changes", async () => {
  const a = await started();
  await rejects(a.w.call(base(a.id, { action: "confirm", razorpay_order_id: "order_x", razorpay_payment_id: "p", razorpay_signature: "s" })), "payment_verification_failed");
  const { w, id, confirm } = await readyToPay();
  await rejects(confirm({ razorpay_order_id: "order_someone_elses" }), "payment_verification_failed");
  await rejects(confirm({ razorpay_payment_id: "" }), "payment_verification_failed");
  assert.equal(shortages(w)[0].payment_status, "pending");
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "created");
  // another session can neither confirm nor decline
  for (const action of ["confirm", "create_order", "decline", "report_payment"]) {
    await rejects(w.call({ action, client_session_id: S2, shortage_id: id }), "not_found");
  }
});

test("duplicate callbacks: the second confirm is harmless; one paid state, one event, one ledger capture", async () => {
  const { w, confirm } = await readyToPay();
  await confirm();
  assert.deepEqual(await confirm(), { paid: true, alreadyPaid: true });
  assert.deepEqual(await confirm({ razorpay_payment_id: "pay_test_DIFFERENT" }), { paid: true, alreadyPaid: true });
  assert.equal(shortages(w)[0].payment_id, "pay_test_1", "the first verified payment id is the one kept");
  assert.equal(events(w, "priority_hold_paid").length, 1);
  assert.equal(w.db.tables.funnel_dp_payments.filter((p) => p.status === "captured").length, 1);
  assert.equal(w.db.tables.funnel_dp_payment_events.filter((e) => e.event_type === "duplicate_confirm").length, 2);
});

test("racing callbacks: exactly one wins, one paid event, one CRM lead", async () => {
  const { w, confirm } = await readyToPay({ dp: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook" });
  const results = await Promise.all([confirm(), confirm(), confirm(), confirm()]);
  assert.equal(results.filter((r) => r.alreadyPaid !== true).length, 1);
  assert.equal(events(w, "priority_hold_paid").length, 1);
  assert.equal(w.cratioPosts().length, 1);
  assert.equal(w.db.tables.funnel_dp_payments.filter((p) => p.status === "captured").length, 1);
});

const sign = (o, p, secret) => createHmac("sha256", secret).update(`${o}|${p}`).digest("hex");
const live = { flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_live_k", RAZORPAY_KEY_SECRET: "s3cret" }, orderId: "order_live_9" } };

test("live: a bad signature is refused and logged; a good signature with matching order AND payment pays and stores the gateway payload", async () => {
  const { w, id, confirm } = await readyToPay(live);
  const good = { razorpay_order_id: "order_live_9", razorpay_payment_id: "pay_live_1", razorpay_signature: sign("order_live_9", "pay_live_1", "s3cret") };
  await rejects(confirm({ ...good, razorpay_signature: "test_signature" }), "payment_verification_failed");
  await rejects(confirm({ ...good, razorpay_signature: sign("order_live_9", "pay_live_1", "wrong") }), "payment_verification_failed");
  assert.equal(shortages(w)[0].payment_status, "pending");
  assert.equal(w.db.tables.funnel_dp_payment_events.filter((e) => e.event_type === "verification_failed").length, 2);
  assert.deepEqual(await confirm(good), { paid: true });
  const p = w.db.tables.funnel_dp_payments[0];
  assert.deepEqual([p.status, p.payment_id, p.method, p.mode], ["captured", "pay_live_1", "upi", "live"]);
  assert.equal(p.raw_payment.vpa, "x@upi", "the gateway's own payment details are preserved");
  assert.equal(shortages(w)[0].payment_status, "paid");
});

test("live: an order or payment that does not match what we asked for (amount, order, status) is refused", async () => {
  const mismatches = [{ orderAmount: 100 }, { orderStatus: "attempted" }, { payAmount: 50000 }, { payOrderId: "order_other" }, { payStatus: "authorized" }, { payStatus: "failed" }, { payStatus: "created" }];
  for (const m of mismatches) {
    const { w, confirm } = await readyToPay({ ...live, razorpay: { ...live.razorpay, ...m } });
    await rejects(confirm({ razorpay_order_id: "order_live_9", razorpay_payment_id: "pay_live_1", razorpay_signature: sign("order_live_9", "pay_live_1", "s3cret") }), "payment_verification_failed");
    assert.equal(shortages(w)[0].payment_status, "pending", JSON.stringify(m));
    assert.equal(events(w, "priority_hold_paid").length, 0);
  }
});

test("a test-mode order can never be paid with a test signature once the site is live", async () => {
  const { w, confirm } = await readyToPay();
  w.db.tables.app_settings.find((r) => r.key === "booking_flow").value.payment_mode = "live";
  w.env.RAZORPAY_KEY_ID = "rzp_live_k";
  w.env.RAZORPAY_KEY_SECRET = "s3cret";
  await rejects(confirm(), "payment_verification_failed");
  assert.equal(shortages(w)[0].payment_status, "pending");
});

// ───────────────────────── the Cratio lead ─────────────────────────

const crm = { dp: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook" };

test("direct DP payment sends funnel labels to Cratio without changing the tracked visit", async () => {
  const { w, confirm } = await readyToPay(crm);
  const lead = w.db.tables.funnel_leads[0];
  Object.assign(lead, { utm_source: "direct", utm_campaign: "direct", utm_medium: "none", utm_content: null, gclid: null });
  await confirm();
  const p = JSON.parse(w.cratioPosts()[0].init.body);
  assert.equal(p.source, "Website - Customer Web Funnel");
  assert.equal(p.utm_source, p.source);
  assert.equal(p.campaignName, "Customer Web Funnel");
  assert.equal(p.utm_campaign, p.campaignName);
  assert.equal(p.leadSource, "Website - Customer Web Funnel");
  assert.equal(p.serviceType, "4W learning");
  assert.deepEqual([lead.utm_source, lead.utm_campaign], ["direct", "direct"]);
});

test("CRM: direct DP delivery includes the instructor on the captured enrollment only", async () => {
  const { w, confirm } = await readyToPay(crm);
  const db = w.db.tables;
  db.funnel_dp_payments[0].enrollment_id = "course1";
  db.Instructor = [{ id_instructor: "i1", name: "Meena" }];
  db.Schedule.push({ enrollment_id: "course1", instructor_id: "i1", status: "booked", date: "2026-12-18", start_time: "11:00" });
  await confirm();
  const body = JSON.parse(w.cratioPosts()[0].init.body);
  assert.equal(body.instructorName, "Meena");
  assert.equal(body.customerLocation, shortages(w)[0].location_label);
});

test("CRM lead: created only after the verified payment, once, with stage 'DP Paid - Classes' and the structured notes", async () => {
  const { w, id, confirm } = await readyToPay(crm);
  assert.equal(w.cratioPosts().length, 0, "nothing is sent before payment");
  await w.call(base(id, { action: "report_payment", outcome: "failed", razorpay_order_id: shortages(w)[0].payment_order_id, error: {} }));
  assert.equal(w.cratioPosts().length, 0, "nothing is sent for a failed payment");
  await w.call(base(id, { action: "create_order" }));
  await confirm();
  const posts = w.cratioPosts();
  assert.equal(posts.length, 1);
  const p = JSON.parse(posts[0].init.body);
  assert.equal(p.leadStage, "DP Paid - Classes");
  assert.equal(p.name, "Dhivya Ganesh");
  assert.equal(p.phone, "919916973137");
  assert.equal(p.email, "dhivyamsc@gmail.com");
  assert.equal(p.courseApplicable, "Beginner course- License No");
  assert.deepEqual([p.courseFee, p.priceOffered, p.expectedRevenue, p.courseTenure], ["5800", "5800", "5800", "10 Hours"], "prices come from the courses table");
  assert.equal(p.vehicleType, "Manual Vehicle");
  assert.equal(p.hasCar, "Yes");
  assert.equal(p.fourWheelerDl, "yes");
  assert.equal(p.twoWheelerDl, "no");
  assert.equal(p.source, "Website - Customer Web Funnel");
  assert.deepEqual([p.campaignName, p.medium, p.utm_source, p.gclid], ["Manual Targeted", "paid_social", "facebook", "g1"]);
  assert.deepEqual([p.paymentId, p.paymentOrderId, p.amountPaid, p.paymentStatus, p.paymentGateway], ["pay_test_1", shortages(w)[0].payment_order_id, "1000", "captured", "razorpay"]);
  assert.match(p.nextFollowUpNotes, new RegExp(`^DP PAID 1000 \\| WANTS CLASSES FROM \\d+ [A-Z]{3} \\d{4} \\| PREFERS: Any day 8-9 AM or 9-10 AM; Mon 4-5 PM \\| MANUAL CAR \\| HAS A CAR \\| COMPLETE COURSE COULD NOT BE ASSIGNED$`));
  const lines = p.additionalNotes.split("\n");
  assert.match(lines[0], /^DP PAID: Rs 1,000 .*Payment ID: pay_test_1 \| 29 Nov 2026 14:30 IST$/);
  assert.ok(lines.some((l) => /^WHY: instructors serve the area but the complete course could not be assigned \(scheduler\.ok=false:INSUFFICIENT_SLOTS\)/.test(l)));
  assert.ok(lines.includes("COURSE: Beginner course- License No | 10 lessons | Rs 5,800"));
  assert.ok(lines.includes("ORIGINAL REQUEST: start 2026-12-05, preferred times 10:00, 11:00"));
  assert.ok(lines.includes("PREFERRED DAYS / TIMES: Any day 8-9 AM or 9-10 AM; Mon 4-5 PM"));
  assert.ok(lines.includes("CUSTOMER NOTE: after 6pm calls"));
  const r = shortages(w)[0];
  assert.deepEqual([r.cratio_status, r.cratio_lead_id, r.cratio_attempts], ["sent", "176625", 1]);
  assert.deepEqual(r.cratio_response, { httpStatus: 200, body: '{"lead_id": 176625}' });
  assert.equal(r.follow_up_note, p.nextFollowUpNotes);
  assert.equal(r.additional_note, p.additionalNotes);
  assert.equal(r.payment_status, "paid", "payment and CRM states are separate");
});

test("CRM lead for a no-instructor record: the note says so and carries the place", async () => {
  const w = world(crm);
  const a = await detectLocationShortage(loc(w, IN_ZONE));
  await w.call(save(a.dp.shortageId, { course_id: COURSE }));
  const o = await w.call(base(a.dp.shortageId, { action: "create_order" }));
  await w.call(base(a.dp.shortageId, { action: "confirm", razorpay_order_id: o.orderId, razorpay_payment_id: "pay_test_A", razorpay_signature: "x" }));
  const p = JSON.parse(w.cratioPosts()[0].init.body);
  assert.match(p.nextFollowUpNotes, /NO ACTIVE INSTRUCTOR IN AREA$/);
  assert.match(p.additionalNotes, /WHY: no active instructor in the customer's area/);
  assert.ok(p.additionalNotes.includes("LOCATION: Kasavanahalli (12.9300, 77.6000)"));
  assert.equal(shortages(w)[0].shortage_reason, "NO_ACTIVE_INSTRUCTOR");
});

test("CRM reply without a lead id: still 'sent', the id stays empty (never invented), the raw reply is kept", async () => {
  const { w, confirm } = await readyToPay({ ...crm, razorpay: { cratioBody: "OK" } });
  await confirm();
  const r = shortages(w)[0];
  assert.deepEqual([r.cratio_status, r.cratio_lead_id], ["sent", null]);
  assert.equal(r.cratio_response.body, "OK");
});

test("a failing CRM never loses the payment; the lead is retried on the next confirm, once, and never duplicated after it succeeds", async () => {
  const w1 = await readyToPay({ ...crm, razorpay: { cratioStatus: 500 } });
  assert.deepEqual(await w1.confirm(), { paid: true });
  let r = shortages(w1.w)[0];
  assert.deepEqual([r.payment_status, r.cratio_status, r.cratio_attempts], ["paid", "failed", 1]);
  assert.deepEqual(r.cratio_response, { httpStatus: 500, body: "boom" });
  // the CRM recovers: the next callback finishes the lead
  const okFetch = async () => ({ ok: true, status: 200, text: async () => '{"lead_id": 555}' });
  w1.w.deps.fetchFn = okFetch;
  const posts = [];
  w1.w.deps.fetchFn = async (u, init) => { posts.push(u); return okFetch(); };
  assert.deepEqual(await w1.confirm(), { paid: true, alreadyPaid: true });
  r = shortages(w1.w)[0];
  assert.deepEqual([r.cratio_status, r.cratio_lead_id, r.cratio_attempts], ["sent", "555", 2]);
  assert.equal(posts.length, 1);
  await w1.confirm();
  await w1.confirm();
  assert.equal(posts.length, 1, "no third lead once it was sent");
});

test("after a CRM failure, several callbacks arriving together create the lead exactly once", async () => {
  const { w, confirm } = await readyToPay({ ...crm, razorpay: { cratioStatus: 500 } });
  await confirm();
  assert.equal(shortages(w)[0].cratio_status, "failed");
  const posts = [];
  w.deps.fetchFn = async (u) => { posts.push(u); return { ok: true, status: 200, text: async () => '{"lead_id": 777}' }; };
  const results = await Promise.all([confirm(), confirm(), confirm(), confirm(), confirm()]);
  assert.ok(results.every((r) => r.alreadyPaid === true));
  assert.equal(posts.length, 1, "one lead, however many callbacks race");
  assert.deepEqual([shortages(w)[0].cratio_status, shortages(w)[0].cratio_lead_id], ["sent", "777"]);
});

for (const [serviceCode, expected] of [
  ["rto_4w_ll_dl", "4W DL+LL +Classes"],
  ["rto_4w_ll", "4W LL+Classes"],
]) test(`paid licence-first reservation keeps only the selected service: ${serviceCode}`, async () => {
  const { w, id } = await started({ dp: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "https://crm.example/hook" });
  await w.call(save(id, { service: "CLASSES_ONLY", licence_type: "DL" }));
  const chooseLicence = (code) => w.call(save(id, { service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode: code } }));
  await chooseLicence("rto_4w_ll_dl");
  const bundle = await w.call(base(id, { action: "get" }));
  await chooseLicence(serviceCode);
  const selected = await w.call(base(id, { action: "get" }));
  assert.equal(shortages(w)[0].licence_type, null);
  assert.equal(selected.licenceServiceCode, serviceCode);
  assert.equal(selected.amount, bundle.amount);
  const courseFee = serviceCode === "rto_4w_ll" ? 7500 : 9800;
  assert.deepEqual(selected.breakdown, { downPayment: 2500, courseFee, balance: courseFee - 2500 });
  const order = await w.call(base(id, { action: "create_order" }));
  assert.deepEqual([order.amount, order.licenceServiceCode, order.quotedTotal], [2500, serviceCode, courseFee]);
  await rejects(chooseLicence(serviceCode === "rto_4w_ll" ? "rto_4w_ll_dl" : "rto_4w_ll"), "quote_changed");
  const confirm = base(id, { action: "confirm", razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "test_signature" });
  await w.call(confirm);
  await w.call(confirm);
  assert.deepEqual([shortages(w)[0].payment_status, shortages(w)[0].cratio_status], ["paid", "sent"]);
  assert.equal(w.cratioPosts().length, 1);
  const payload = JSON.parse(w.cratioPosts()[0].init.body);
  assert.equal(payload.leadStage, "DP Paid - LL/DL");
  assert.equal(payload.serviceType, expected);
  assert.equal(payload.amountPaid, "2500");
  if (serviceCode === "rto_4w_ll") assert.match(payload.additionalNotes, /Licence service: 4W LL only\./);
});

test("changing the licence while a gateway order is being prepared never opens checkout on the old quote", async () => {
  const { w, id } = await started({ flow: { payment_mode: "live" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_live_example", RAZORPAY_KEY_SECRET: "secret" } } });
  const select = (serviceCode) => w.call(save(id, { service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode } }));
  await select("rto_4w_ll_dl");
  const fetch = w.deps.fetchFn;
  w.deps.fetchFn = async (url, init) => {
    if (String(url).endsWith("/orders") && init.method === "POST") await select("rto_4w_ll");
    return fetch(url, init);
  };
  await rejects(w.call(base(id, { action: "create_order" })), "reservation_changed");
  assert.equal(shortages(w)[0].payment_order_id, null, "stale checkout is not handed to the customer");
  const order = await w.call(base(id, { action: "create_order" }));
  assert.deepEqual([order.amount, order.licenceServiceCode, order.quotedTotal], [2500, "rto_4w_ll", 7500]);
  assert.equal(w.db.tables.funnel_dp_payments.length, 1, "only one gateway order is needed for the same deposit amount");
});

test("licence-first DP refuses an invalid licence option instead of taking a base-price deposit", async () => {
  const { w, id } = await started();
  await rejects(w.call(save(id, {
    service: "CLASSES_AND_RTO",
    licence: { hasFourWheelerDl: false, serviceCode: "invalid" },
  })), "reservation_quote_required");
  assert.equal(w.db.tables.funnel_dp_payments.length, 0);
});

test("legacy base-only licence-first reservations cannot open a new payment order", async () => {
  const { w, id } = await started();
  await w.call(save(id));
  const row = shortages(w)[0];
  Object.assign(row, { service: "CLASSES_AND_RTO", licence_type: null, licence: { hasFourWheelerDl: false, serviceCode: "rto_4w_ll_dl" }, quoted_total: null });
  const summary = await w.call(base(id, { action: "get" }));
  assert.equal(summary.breakdown.balance, null);
  await rejects(w.call(base(id, { action: "create_order" })), "reservation_quote_required");
  assert.equal(w.db.tables.funnel_dp_payments.length, 0);
  assert.equal(w.fetchFns.length, 0);
});

test("licence-first DP uses ₹2,500 and preserves the saved LL+DL quote on retries", async () => {
  const w = world();
  w.db.tables.Courses[0].price = 10000;
  const { dp } = await detectLocationShortage(loc(w, IN_ZONE));
  const id = dp.shortageId;
  const shortage = shortages(w)[0];
  const input = save(id, { course_id: COURSE, service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, twoWheelerLicenseState: "none", serviceCode: "rto_4w_ll_dl" } });
  await w.call(input);
  assert.equal(shortage.course_price, 10000);
  assert.equal(shortage.quoted_total, 14000);
  assert.deepEqual((await w.call(base(id, { action: "get" }))).breakdown, {
    downPayment: 2500, courseFee: 14000, balance: 11500,
  });
  w.db.tables.booking_addons[1].price = 4800;
  await w.call(input);
  assert.equal(shortage.quoted_total, 14000, "retry must not reprice the quote");
  const order = await w.call(base(id, { action: "create_order" }));
  assert.equal(order.amount, 2500);
  assert.equal(w.db.tables.funnel_dp_payments[0].amount, 2500);
  const confirm = base(id, { action: "confirm", razorpay_order_id: order.orderId, razorpay_payment_id: "pay_test_1", razorpay_signature: "test_signature" });
  await w.call(confirm);
  await w.call(confirm);
  assert.equal(w.db.tables.funnel_dp_payments.length, 1);
  w.db.tables.app_settings.find((row) => row.key === "priority_hold").value.no_licence_amount = 3000;
  const paid = await w.call(base(id, { action: "get" }));
  assert.equal(paid.amount, 2500, "later settings do not change the captured deposit");
  assert.equal(paid.breakdown.balance, 11500);
});

test("the new Website catalogue sets the licence-first DP balance without mutating shared prices", async () => {
  const w = world({ razorpay: { env: { FUNNEL_WEBSITE_PRICING_PILOT_ORIGINS: "https://testing.example" } } });
  w.deps.origin = "https://testing.example";
  const course = w.db.tables.Courses[0];
  const oldPrice = course.price;
  w.db.tables.app_settings.push({ key: "website_catalogue_pricing", value: {
    courses: { [COURSE]: 7000 }, addons: { rto_4w_ll_dl: 4000 },
  } });
  const { dp } = await detectLocationShortage(loc(w, IN_ZONE));
  const id = dp.shortageId;
  await w.call(save(id, { course_id: COURSE, service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode: "rto_4w_ll_dl" } }));
  assert.deepEqual((await w.call(base(id, { action: "get" }))).breakdown, {
    downPayment: 2500, courseFee: 11000, balance: 8500,
  });
  assert.equal(course.price, oldPrice);
});

for (const licence_type of ["LL", "DL"]) {
  test(`existing ${licence_type} keeps the ordinary configured deposit`, async () => {
    const { w, id } = await started();
    await w.call(save(id, { licence_type, service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: licence_type === "DL" } }));
    assert.equal((await w.call(base(id, { action: "get" }))).amount, 1000);
    assert.equal((await w.call(base(id, { action: "create_order", amount: 1 }))).amount, 1000);
  });
}
test("the testing-origin pilot uses ₹2,500 on gateway-test orders and leaves other origins at ₹1,000", async () => {
  for (const [origin, amount] of [["https://testing.example", 2500], ["https://www.example", 1000]]) {
    const { w, id } = await started({ flow: { payment_mode: "test", deposit_gateway_test: true }, razorpay: {
      env: { FUNNEL_RAZORPAY_TEST_KEY_ID: "rzp_test_dp", FUNNEL_RAZORPAY_TEST_KEY_SECRET: "gt_sec", FUNNEL_LICENCE_DEPOSIT_PILOT_ORIGINS: "https://testing.example" },
    } });
    w.deps.origin = origin;
    const row = shortages(w)[0];
    row.course_price = 10000;
    await w.call(save(id, { service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode: "rto_4w_ll_dl" } }));
    assert.equal((await w.call({ action: "config" })).noLicenceAmount, amount);
    assert.deepEqual((await w.call(base(id, { action: "get" }))).breakdown, { downPayment: amount, courseFee: 14000, balance: 14000 - amount });
    assert.equal((await w.call(base(id, { action: "create_order", amount: 1 }))).amount, amount);
    const request = w.fetchFns.find((call) => call.url.endsWith('/orders') && call.init.method === 'POST');
    assert.equal(JSON.parse(request.init.body).amount, amount * 100);
  }
});

 test("licence-first without a configured deposit cannot fall back to the licence-holder rate", async () => {
  const { w, id } = await started({ dp: { enabled: true, amount: 1000, no_licence_amount: null } });
  await rejects(w.call(save(id, { service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode: "rto_4w_ll" } })), "deposit_not_configured");
  assert.equal(w.db.tables.funnel_dp_payments.length, 0);
});

test("a licence service included in the driving course is not charged twice", async () => {
  const { w, id } = await started();
  w.db.tables.course_addons.push({ course_id: COURSE, addon_id: "bundle-addon", included: true });
  await w.call(save(id, { service: "CLASSES_AND_RTO", licence: { hasFourWheelerDl: false, serviceCode: "rto_4w_ll_dl" } }));
  assert.equal(shortages(w)[0].quoted_total, shortages(w)[0].course_price);
});

test("CRM switch off, or no webhook configured: the payment is recorded and the status says why", async () => {
  const off = await readyToPay();
  await off.confirm();
  assert.equal(shortages(off.w)[0].cratio_status, "disabled");
  const unconfigured = await readyToPay({ dp: { enabled: true, amount: 1000, cratio_enabled: true }, cratioUrl: "" });
  await unconfigured.confirm();
  assert.deepEqual([shortages(unconfigured.w)[0].payment_status, shortages(unconfigured.w)[0].cratio_status], ["paid", "not_configured"]);
  assert.equal(unconfigured.w.fetchFns.length, 0);
});

test("CRM key mapping can be changed in settings without touching code", async () => {
  const { w, confirm } = await readyToPay({ dp: { enabled: true, amount: 1000, cratio_enabled: true, cratio_keys: { vehicleType: "Vehicle Type", hasCar: null } }, cratioUrl: "https://crm.example/hook" });
  await confirm();
  const p = JSON.parse(w.cratioPosts()[0].init.body);
  assert.equal(p["Vehicle Type"], "Manual Vehicle");
  assert.ok(!("hasCar" in p) && !("vehicleType" in p));
});

// ───────────────────────── abandoning, history ─────────────────────────

test("declining closes the record without losing it; a later genuine request makes a new record and keeps the old one", async () => {
  const { w, id } = await readyToPay();
  assert.deepEqual(await w.call(base(id, { action: "decline" })), { status: "declined" });
  assert.deepEqual(await w.call(base(id, { action: "decline" })), { status: "declined" });
  assert.equal(events(w, "priority_hold_declined").length, 1);
  assert.equal(shortages(w).length, 1, "the record is kept (shortage data is recorded whether or not the customer pays)");
  const again = await detectAssignmentShortage(gap(w));
  assert.notEqual(again.shortageId, id);
  assert.equal(shortages(w).length, 2);
  assert.equal(shortages(w).find((r) => r.id === id).status, "declined");
});

test("a completed hosted course payment blocks a down-payment order before booking confirmation", async () => {
  const { w, id } = await started();
  await w.call(save(id));
  const phone = shortages(w)[0].phone_normalized;
  w.db.tables.Learner.push({ id: "buyer", phone: "+91" + phone });
  w.db.tables.booking.push({ id: "paid-course", learner_id: "buyer", status: "created", course_id: COURSE, created_at: "2026-11-29T09:00:00Z" });
  w.db.tables.enrollment.push({ learner_id: "buyer", course_id: COURSE, payment_id: "hosted-paid", acquired_via_funnel: true });
  w.db.tables.payment.push({ id: "hosted-paid", status: "completed", created_at: "2026-11-29T09:01:00Z" });
  await rejects(w.call(base(id, { action: "create_order" })), "purchase_complete");
  assert.equal(w.db.tables.funnel_dp_payments.length, 0);
});

test("a paid record cannot be declined or have its preferences rewritten", async () => {
  const { w, id, confirm } = await readyToPay();
  await confirm();
  await rejects(w.call(base(id, { action: "decline" })), "purchase_complete");
  await rejects(w.call(save(id)), "purchase_complete");
  assert.equal(shortages(w)[0].payment_status, "paid");
});

test("abandoned before paying: the record, its preferences and the unpaid order all remain", async () => {
  const { w, id } = await readyToPay();
  assert.equal(shortages(w).length, 1);
  assert.equal(shortages(w)[0].payment_status, "pending");
  assert.ok(shortages(w)[0].preferences);
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "created");
  assert.equal(shortages(w)[0].cratio_status, "not_attempted");
  assert.ok(id);
});

test("unknown actions are refused", async () => {
  const { w, id } = await started();
  await rejects(w.call(base(id, { action: "refund_everything" })), "validation_error");
});

test("gateway_test mode enforces rzp_test_ prefix, verifies captured payment, and recovers lost callbacks on create_order", async () => {
  const gt = { flow: { payment_mode: "gateway_test" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" }, orderId: "order_gt_1" } };
  const { w, id, order, confirm } = await readyToPay(gt);
  assert.equal(order.mode, "gateway_test");
  assert.equal(order.key, "rzp_test_dp");
  const sig = sign("order_gt_1", "pay_live_1", "gt_sec");
  assert.deepEqual(await confirm({ razorpay_payment_id: "pay_live_1", razorpay_signature: sig }), { paid: true });
  assert.equal(w.db.tables.funnel_dp_payments[0].mode, "gateway_test");

  // Wrong prefix refused
  const bad = await started({ flow: { payment_mode: "gateway_test" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_live_wrong", RAZORPAY_KEY_SECRET: "gt_sec" } } });
  await bad.w.call(save(bad.id));
  await rejects(bad.w.call(base(bad.id, { action: "create_order" })), "payment_not_configured");

  // Lost callback recovery on create_order
  const rec = await started({
    flow: { payment_mode: "gateway_test" },
    razorpay: {
      env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" },
      orderId: "order_gt_rec",
      orderPayments: [{ id: "pay_live_1", status: "captured" }],
    },
  });
  await rec.w.call(save(rec.id));
  const o1 = await rec.w.call(base(rec.id, { action: "create_order" }));
  assert.equal(o1.orderId, "order_gt_rec");
  const o2 = await rec.w.call(base(rec.id, { action: "create_order" }));
  assert.deepEqual(o2, { status: "paid", shortageId: rec.id });
  assert.equal(shortages(rec.w)[0].payment_status, "paid");
});

test("deposit Razorpay switch shares the ledger the Operations Webapp reads", async () => {
  const { w, order, confirm } = await readyToPay({
    flow: { payment_mode: "test", deposit_gateway_test: true },
    razorpay: { env: { FUNNEL_RAZORPAY_TEST_KEY_ID: "rzp_test_dp", FUNNEL_RAZORPAY_TEST_KEY_SECRET: "gt_sec" }, orderId: "order_shared_dp" },
  });
  assert.equal(order.mode, "gateway_test");
  assert.equal(order.key, "rzp_test_dp");
  assert.equal(w.db.tables.funnel_dp_payments[0].mode, "gateway_test", "the test deposit still lands in funnel_dp_payments");
  const sig = sign("order_shared_dp", "pay_live_1", "gt_sec");
  assert.deepEqual(await confirm({ razorpay_payment_id: "pay_live_1", razorpay_signature: sig }), { paid: true });
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "captured");
});

test("DP concurrent create_order creates at most one order and reconciles stuck creating claims after lease expiry", async () => {
  const w = world({ flow: { payment_mode: "gateway_test" }, razorpay: { env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" }, orderId: "order_conc_1" } });
  const dp = await detectAssignmentShortage(gap(w));
  const id = dp.shortageId;
  await w.call(save(id));

  // Racing create_order calls: one creates, the other hits recovery_required (same claim, zero duplicate POST /orders)
  const settled = await Promise.allSettled([
    w.call(base(id, { action: "create_order" })),
    w.call(base(id, { action: "create_order" })),
  ]);
  const orderPosts = w.fetchFns.filter((c) => c.url.endsWith("/v1/orders") && c.init?.method === "POST");
  assert.equal(orderPosts.length, 1);
  assert.equal(w.db.tables.funnel_dp_payments.length, 1);
  assert.ok(settled.some((r) => r.status === "fulfilled" && r.value.orderId === "order_conc_1"));

  // Stuck creating row past lease adopts matching order by receipt without creating a duplicate
  const w2 = world({
    flow: { payment_mode: "gateway_test" },
    razorpay: { env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" } },
  });
  const dp2 = await detectAssignmentShortage(gap(w2));
  await w2.call(save(dp2.shortageId));
  const stuckId = "44444444-4444-4444-8444-444444444444";
  w2.db.tables.funnel_dp_payments.push({
    id: stuckId,
    shortage_id: dp2.shortageId,
    client_session_id: S1,
    mode: "gateway_test",
    status: "creating",
    order_id: null,
    amount: 1000,
    attempts: 0,
    created_at: "2026-11-29T08:50:00.000Z",
    attempt_expires_at: "2026-11-29T08:50:30.000Z",
  });
  w2.deps.fetchFn = async (url, init) => {
    w2.fetchFns.push({ url: String(url), init });
    if (String(url).includes("orders?receipt=")) {
      return { ok: true, status: 200, json: async () => ({ items: [{ id: "order_adopted_1", receipt: `dp_${stuckId}` }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  const adopted = await w2.call(base(dp2.shortageId, { action: "create_order" }));
  assert.equal(adopted.orderId, "order_adopted_1");
  assert.equal(w2.fetchFns.filter((c) => c.init?.method === "POST").length, 0);
});

test("DP retry after a price change recovers a captured old-price order instead of double-charging, and supersedes unpaid old orders", async () => {
  // 1) Old-price order already captured on Razorpay (dropped callback) before price increased 1000 -> 1500:
  const paidBeforeChange = await started({
    dp: { enabled: true, amount: 1000, cratio_enabled: false },
    flow: { payment_mode: "gateway_test" },
    razorpay: {
      env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" },
      orderId: "order_old_1000",
      orderPayments: [{ id: "pay_live_1", status: "captured" }],
    },
  });
  await paidBeforeChange.w.call(save(paidBeforeChange.id));
  const first = await paidBeforeChange.w.call(base(paidBeforeChange.id, { action: "create_order" }));
  assert.equal(first.orderId, "order_old_1000");

  // Price changes in app_settings from 1000 to 1500
  const dpSetting = paidBeforeChange.w.db.tables.app_settings.find((r) => r.key === "priority_hold");
  dpSetting.value = { enabled: true, amount: 1500, cratio_enabled: false };
  paidBeforeChange.w.fetchFns.length = 0;

  const retriedPaid = await paidBeforeChange.w.call(base(paidBeforeChange.id, { action: "create_order" }));
  assert.deepEqual(retriedPaid, { status: "paid", shortageId: paidBeforeChange.id });
  assert.equal(shortages(paidBeforeChange.w)[0].payment_status, "paid");
  assert.equal(paidBeforeChange.w.fetchFns.filter((c) => c.init?.method === "POST").length, 0, "must not create a second Razorpay order");

  // 2) Old-price order genuinely unpaid before price increased 1000 -> 1500: supersedes old order and creates new 1500 order
  const unpaidChange = await started({
    dp: { enabled: true, amount: 1000, cratio_enabled: false },
    flow: { payment_mode: "gateway_test" },
    razorpay: {
      env: { RAZORPAY_KEY_ID: "rzp_test_dp", RAZORPAY_KEY_SECRET: "gt_sec" },
      orderId: "order_unpaid_1000",
      orderPayments: [],
    },
  });
  await unpaidChange.w.call(save(unpaidChange.id));
  await unpaidChange.w.call(base(unpaidChange.id, { action: "create_order" }));

  const dpSetting2 = unpaidChange.w.db.tables.app_settings.find((r) => r.key === "priority_hold");
  dpSetting2.value = { enabled: true, amount: 1500, cratio_enabled: false };
  unpaidChange.w.deps.fetchFn = async (url, init) => {
    unpaidChange.w.fetchFns.push({ url: String(url), init });
    if (String(url).endsWith("/payments")) return { ok: true, status: 200, json: async () => ({ items: [] }) };
    if (String(url).endsWith("/v1/orders") && init?.method === "POST") {
      return { ok: true, status: 200, json: async () => ({ id: "order_new_1500", amount: 150000, currency: "INR" }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const nextOrder = await unpaidChange.w.call(base(unpaidChange.id, { action: "create_order" }));
  assert.equal(nextOrder.orderId, "order_new_1500");
  assert.equal(nextOrder.amount, 1500);
  const oldRow = unpaidChange.w.db.tables.funnel_dp_payments.find((r) => r.order_id === "order_unpaid_1000");
  assert.equal(oldRow.status, "superseded");
});
