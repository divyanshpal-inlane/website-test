// Phase 4 DP flow: pure rules (triggers, popup wording, preferences, notes, Cratio payload).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SAME_PLACE_METRES,
  distanceMetres,
  ASSIGNMENT_FAILURE_REASONS,
  CRATIO_LEAD_STAGE,
  DEFAULT_CRATIO_KEYS,
  buildAdditionalNote,
  buildCratioLead,
  buildFollowUpNote,
  classifyAssignmentFailure,
  classifyLocation,
  dpPopupMessage,
  extractCratioLeadId,
  formatWindowTime,
  normalizeDpPreferences,
  readDpSettings,
  shortageFingerprint,
  summariseWindows,
} from "../_shared/dpFlow.ts";
import { isInWhiteZone, parseWhiteZone } from "../_shared/whiteZone.ts";

const TODAY = "2026-11-29";
const prefs = (over = {}) => ({
  startDate: "2026-12-24",
  flexible: false,
  windows: [{ days: [], start: "08:00", end: "09:00" }],
  transmission: "manual",
  hasCar: true,
  notes: "",
  ...over,
});

// ───────────── the two triggers, and everything that must NOT trigger ─────────────

test("Case B: only the scheduler's 'complete course cannot be assigned' reasons are a shortage", () => {
  assert.deepEqual([...ASSIGNMENT_FAILURE_REASONS], ["INSUFFICIENT_SLOTS", "NO_AVAILABILITY"]);
  assert.equal(classifyAssignmentFailure("INSUFFICIENT_SLOTS"), "COURSE_ASSIGNMENT_FAILED");
  assert.equal(classifyAssignmentFailure("NO_AVAILABILITY"), "COURSE_ASSIGNMENT_FAILED");
});

test("no false DP: contention, validation, already assigned, no-instructor-in-plan, confirm failures and garbage never trigger", () => {
  for (const reason of ["CONTENTION", "INVALID_REQUEST", "ALREADY_ASSIGNED", "NO_INSTRUCTOR", "CONFIRM_FAILED", "insufficient_slots", "", " INSUFFICIENT_SLOTS", null, undefined, 0, {}, ["INSUFFICIENT_SLOTS"]]) {
    assert.equal(classifyAssignmentFailure(reason), null, `must not trigger: ${JSON.stringify(reason)}`);
  }
});

test("Case A: inside the white zone AND not serviceable", () => {
  assert.equal(classifyLocation({ inWhiteZone: true, serviceable: false }), "NO_ACTIVE_INSTRUCTOR");
});

test("no false DP: serviceable points, points outside the white zone and an unreadable zone never trigger", () => {
  assert.equal(classifyLocation({ inWhiteZone: true, serviceable: true }), null);
  assert.equal(classifyLocation({ inWhiteZone: false, serviceable: false }), null, "outside the white zone stays 'not serviceable'");
  assert.equal(classifyLocation({ inWhiteZone: null, serviceable: false }), null, "unknown is never inside");
  assert.equal(classifyLocation({ inWhiteZone: false, serviceable: true }), null);
});

test("popup wording is exactly the specified text, with the amount from the setting", () => {
  assert.equal(dpPopupMessage("NO_ACTIVE_INSTRUCTOR", 1000), "We currently don't have an active instructor available in your area. You can proceed by paying a ₹1,000 down payment.");
  assert.equal(dpPopupMessage("COURSE_ASSIGNMENT_FAILED", 1000), "We currently cannot assign an instructor for your complete course schedule. You can proceed by paying a ₹1,000 down payment.");
  assert.match(dpPopupMessage("COURSE_ASSIGNMENT_FAILED", 1500), /₹1,500 down payment/);
});

test("fingerprints: a retry of the same request collapses, a genuinely separate request does not", () => {
  const a = shortageFingerprint("NO_ACTIVE_INSTRUCTOR", { latitude: 12.9058, longitude: 77.6431 });
  assert.equal(a, shortageFingerprint("NO_ACTIVE_INSTRUCTOR", { latitude: 12.9061, longitude: 77.6434 }), "same ~100 m bucket");
  assert.notEqual(a, shortageFingerprint("NO_ACTIVE_INSTRUCTOR", { latitude: 13.02, longitude: 77.64309 }), "another place");
  const b = shortageFingerprint("COURSE_ASSIGNMENT_FAILED", { courseId: "c1" });
  assert.equal(b, shortageFingerprint("COURSE_ASSIGNMENT_FAILED", { courseId: "c1", latitude: 1, longitude: 2 }));
  assert.notEqual(b, shortageFingerprint("COURSE_ASSIGNMENT_FAILED", { courseId: "c2" }), "another course");
  assert.notEqual(a, b);
});

// ───────────── white zone geometry ─────────────

const square = (n, s, w, e) => [
  { lat: s, lng: w }, { lat: s, lng: e }, { lat: n, lng: e }, { lat: n, lng: w }, { lat: s, lng: w },
];

test("white zone: inside a serviceable ring and outside every excluded pocket", () => {
  const pieces = parseWhiteZone([
    { kind: "serviceable", coordinates: square(13.0, 12.8, 77.5, 77.8) },
    { kind: "excluded", coordinates: square(12.92, 12.90, 77.60, 77.64) },
  ]);
  assert.equal(isInWhiteZone(12.85, 77.55, pieces), true);
  assert.equal(isInWhiteZone(12.91, 77.62, pieces), false, "inside an excluded pocket");
  assert.equal(isInWhiteZone(13.5, 77.55, pieces), false, "outside every serviceable ring");
});

test("white zone: no usable serviceable piece means UNKNOWN, never 'inside'", () => {
  assert.equal(isInWhiteZone(12.85, 77.55, []), null);
  assert.equal(isInWhiteZone(12.85, 77.55, parseWhiteZone([{ kind: "excluded", coordinates: square(13, 12, 77, 78) }])), null);
  assert.equal(parseWhiteZone([{ kind: "serviceable", coordinates: "garbage" }, { kind: "serviceable", coordinates: [{ lat: 1, lng: 2 }] }, { kind: "weird", coordinates: square(1, 0, 0, 1) }, null, 5, undefined]).length, 0);
});

// ───────────── settings ─────────────

test("settings: absent = everything OFF, amount from the row (1000 default, bounded), key overrides sanitised", () => {
  assert.deepEqual(readDpSettings(undefined), { enabled: false, amount: 1000, noLicenceAmount: null, cratioEnabled: false, cratioKeys: {} });
  const s = readDpSettings({ enabled: true, amount: 1500, cratio_enabled: true, cratio_keys: { vehicleType: "Vehicle Type", hasCar: null, bad: "x;drop", leadStage: 5 } });
  assert.equal(s.enabled, true);
  assert.equal(s.amount, 1500);
  assert.deepEqual(s.cratioKeys, { vehicleType: "Vehicle Type", hasCar: null });
  assert.equal(readDpSettings({ no_licence_amount: 2500 }).noLicenceAmount, 2500);
  assert.equal(readDpSettings({ no_licence_amount: -1 }).noLicenceAmount, null);
  assert.equal(readDpSettings({ amount: -1 }).amount, 1000);
  assert.equal(readDpSettings({ amount: 12.5 }).amount, 1000);
  assert.equal(readDpSettings({ enabled: "true" }).enabled, false);
});

// ───────────── customer preferences ─────────────

test("preferences: a complete valid form is accepted and normalised", () => {
  const r = normalizeDpPreferences({ startDate: "2026-12-24", windows: [{ days: ["wed", "mon", "mon"], start: "16:30", end: "17:30" }, { days: [], start: "08:00", end: "09:00" }, { days: [], start: "08:00", end: "09:00" }], transmission: "manual", hasCar: false, notes: "  call after\n 6 \u0000pm " }, TODAY);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.windows, [{ days: ["mon", "wed"], start: "16:30", end: "17:30" }, { days: [], start: "08:00", end: "09:00" }]);
  assert.equal(r.value.notes, "call after 6 pm");
  assert.equal(r.value.hasCar, false);
});

test("preferences: flexible needs no windows; defaults are safe", () => {
  const r = normalizeDpPreferences({ startDate: TODAY, flexible: true }, TODAY);
  assert.equal(r.ok, true);
  assert.deepEqual([r.value.flexible, r.value.windows.length, r.value.transmission, r.value.hasCar], [true, 0, "either", null]);
});

test("preferences: bad input is refused with a clear reason (nothing guessed)", () => {
  const bad = (p, re) => { const r = normalizeDpPreferences(p, TODAY); assert.equal(r.ok, false, JSON.stringify(p)); assert.match(r.message, re); };
  bad(null, /when you'd like/i);
  bad({}, /start/i);
  bad({ startDate: "2026-11-28", flexible: true }, /past/i);
  bad({ startDate: "2026-02-30", flexible: true }, /start/i);
  bad({ startDate: "2027-09-01", flexible: true }, /six months/i);
  bad({ startDate: TODAY }, /at least one time|flexible/i);
  bad({ startDate: TODAY, windows: [] }, /at least one time|flexible/i);
  bad({ startDate: TODAY, windows: [{ days: [], start: "08:15", end: "09:00" }] }, /hour or half hour/i);
  bad({ startDate: TODAY, windows: [{ days: [], start: "09:00", end: "09:00" }] }, /end after/i);
  bad({ startDate: TODAY, windows: [{ days: [], start: "10:00", end: "09:00" }] }, /end after/i);
  bad({ startDate: TODAY, windows: [{ days: [], start: "04:00", end: "06:00" }] }, /5 AM and 11 PM/i);
  bad({ startDate: TODAY, windows: [{ days: [], start: "21:00", end: "23:30" }] }, /5 AM and 11 PM/i);
  bad({ startDate: TODAY, windows: [{ days: ["funday"], start: "08:00", end: "09:00" }] }, /day/i);
  bad({ startDate: TODAY, windows: Array.from({ length: 31 }, (_, i) => ({ days: [], start: "08:00", end: `${String(9 + (i % 5)).padStart(2, "0")}:00` })) }, /thirty/i);
});

test("preferences: the start date may be today, and up to 180 days out", () => {
  assert.equal(normalizeDpPreferences({ startDate: TODAY, flexible: true }, TODAY).ok, true);
  assert.equal(normalizeDpPreferences({ startDate: "2027-05-28", flexible: true }, TODAY).ok, true);
  assert.equal(normalizeDpPreferences({ startDate: "2027-05-29", flexible: true }, TODAY).ok, false);
});

// ───────────── readable notes ─────────────

test("time windows read the way the team writes them", () => {
  assert.equal(formatWindowTime("08:00", "09:00"), "8-9 AM");
  assert.equal(formatWindowTime("16:30", "17:30"), "4:30-5:30 PM");
  assert.equal(formatWindowTime("11:00", "13:00"), "11 AM-1 PM");
  assert.equal(formatWindowTime("12:00", "13:00"), "12-1 PM");
  assert.equal(formatWindowTime("06:30", "07:30"), "6:30-7:30 AM");
});

test("windows with the same days are joined with 'or', different days with ';'", () => {
  const p = prefs({ windows: [{ days: [], start: "08:00", end: "09:00" }, { days: [], start: "09:00", end: "10:00" }, { days: ["mon"], start: "16:00", end: "17:00" }, { days: ["mon"], start: "16:30", end: "17:30" }] });
  assert.equal(summariseWindows(p), "Any day 8-9 AM or 9-10 AM; Mon 4-5 PM or 4:30-5:30 PM");
  assert.equal(summariseWindows(prefs({ flexible: true, windows: [] })), "Flexible - any day, any time");
  assert.equal(summariseWindows(prefs({ windows: [{ days: ["sat", "sun"], start: "07:00", end: "08:00" }] })), "Sat, Sun 7-8 AM");
});

const ctx = (over = {}) => ({
  amountRupees: 1000,
  reason: "NO_ACTIVE_INSTRUCTOR",
  preferences: prefs({ windows: [{ days: [], start: "08:00", end: "09:00" }, { days: [], start: "09:00", end: "10:00" }, { days: ["mon"], start: "16:00", end: "17:00" }] }),
  paymentId: "pay_ABC123",
  paidAtIst: "29 Nov 2026 14:41 IST",
  course: { name: "Comprehensive/Beginner's course", price: 10000, totalLessons: 10 },
  location: { label: "Kasavanahalli", latitude: 12.9056, longitude: 77.6431 },
  originalRequest: null,
  algorithmFlag: null,
  ...over,
});

test("Next Follow-up Notes: one line in the team's style, with DP, start date, preferences and the reason", () => {
  assert.equal(
    buildFollowUpNote(ctx()),
    "DP PAID 1000 | WANTS CLASSES FROM 24 DEC 2026 | PREFERS: Any day 8-9 AM or 9-10 AM; Mon 4-5 PM | MANUAL CAR | HAS A CAR | NO ACTIVE INSTRUCTOR IN AREA",
  );
  const b = buildFollowUpNote(ctx({ reason: "COURSE_ASSIGNMENT_FAILED", preferences: prefs({ transmission: "either", hasCar: null }) }));
  assert.match(b, /COMPLETE COURSE COULD NOT BE ASSIGNED$/);
  assert.ok(!/CAR/.test(b.replace("COULD NOT", "")), "no car/transmission text when the customer did not say");
  assert.ok(buildFollowUpNote(ctx()).length <= 480);
});

test("Additional Notes: structured lines carrying the payment, the reason, the course, the place and the preferences", () => {
  const n = buildAdditionalNote(ctx({ originalRequest: { startDate: "2026-12-05", preferredTimes: ["10:00", "11:00"] } }));
  const lines = n.split("\n");
  assert.match(lines[0], /^DP PAID: Rs 1,000 .*Payment ID: pay_ABC123 \| 29 Nov 2026 14:41 IST$/);
  assert.match(lines[1], /^WHY: no active instructor in the customer's area/);
  assert.ok(lines.includes("COURSE: Comprehensive/Beginner's course | 10 lessons | Rs 10,000"));
  assert.ok(lines.includes("LOCATION: Kasavanahalli (12.9056, 77.6431)"));
  assert.ok(lines.includes("ORIGINAL REQUEST: start 2026-12-05, preferred times 10:00, 11:00"));
  assert.ok(lines.includes("CLASSES FROM: 24 Dec 2026"));
  assert.ok(lines.includes("PREFERRED DAYS / TIMES: Any day 8-9 AM or 9-10 AM; Mon 4-5 PM"));
  assert.ok(lines.includes("Transmission: Manual | Has a car: Yes"));
  const b = buildAdditionalNote(ctx({ reason: "COURSE_ASSIGNMENT_FAILED", algorithmFlag: "scheduler.ok=false:INSUFFICIENT_SLOTS" }));
  assert.match(b, /WHY: instructors serve the area but the complete course could not be assigned \(scheduler\.ok=false:INSUFFICIENT_SLOTS\)\./);
  assert.ok(buildAdditionalNote(ctx({ preferences: prefs({ notes: "x".repeat(300) }) })).length <= 1500);
});

// ───────────── the CRM payload ─────────────

const lead = (over = {}) => ({
  name: "Dhivya Ganesh", email: "dhivyamsc@gmail.com", phone10: "9916973137", amountRupees: 1000, reason: "NO_ACTIVE_INSTRUCTOR",
  preferences: prefs(), followUpNote: "FOLLOW", additionalNote: "ADDITIONAL", locationLabel: "Kasavanahalli",
  course: { name: "Beginner course- License No", price: 5800, totalLessons: 10 }, fourWheelerDl: true, twoWheelerDl: false,
  payment: { paymentId: "pay_ABC123", orderId: "order_XYZ", status: "captured", gateway: "razorpay", paidAtIso: "2026-11-29T09:00:00.000Z" },
  attribution: { utmSource: "facebook", utmMedium: "paid_social", utmCampaign: "Manual Targeted", utmContent: "c1", gclid: "g1" },
  leadDateIso: "2026-11-29T09:00:00.000Z",
  ...over,
});

test("Cratio payload: stage 'DP Paid - Classes', contact, course, vehicle and source fields, all strings", () => {
  const p = buildCratioLead(lead());
  assert.equal(CRATIO_LEAD_STAGE, "DP Paid - Classes");
  assert.equal(p.leadStage, "DP Paid - Classes");
  assert.equal(p.name, "Dhivya Ganesh");
  assert.equal(p.phone, "919916973137");
  assert.equal(p.email, "dhivyamsc@gmail.com");
  assert.equal(p.additionalNotes, "ADDITIONAL");
  assert.equal(p.nextFollowUpNotes, "FOLLOW");
  assert.equal(p.customerLocation, "Kasavanahalli");
  assert.equal(p.serviceType, "4W learning");
  assert.equal(p.fourWheelerDl, "yes");
  assert.equal(p.twoWheelerDl, "no");
  assert.equal(p.courseApplicable, "Beginner course- License No");
  for (const [name, hasDl, dl, option] of [
    ["Mini Course - Parking", false, "no", "Mini course Parking - Yes"],
    ["Mini Course - Flyover", true, "yes", "Mini course Flyover - No"],
  ]) {
    const mapped = buildCratioLead(lead({ course: { name, price: 2000, totalLessons: 2 }, fourWheelerDl: hasDl }));
    assert.equal(mapped.fourWheelerDl, dl);
    assert.equal(mapped.courseApplicable, option);
  }
  assert.equal(p.courseTenure, "10 Hours");
  assert.equal(p.vehicleType, "Manual Vehicle");
  assert.equal(p.hasCar, "Yes");
  assert.equal(p.source, "Website - Customer Web Funnel");
  assert.equal(p.campaignName, "Manual Targeted");
  assert.equal(p.campaignContent, "c1");
  assert.equal(p.medium, "paid_social");
  assert.equal(p.leadDate, "2026-11-29T09:00:00.000Z");
  assert.equal(p.utm_source, "facebook");
  for (const v of Object.values(p)) assert.equal(typeof v, "string");
});

test("Cratio payload: the course fee, price offered and expected revenue come from the supplied course price, never a constant", () => {
  assert.deepEqual([buildCratioLead(lead()).courseFee, buildCratioLead(lead()).priceOffered, buildCratioLead(lead()).expectedRevenue], ["5800", "5800", "5800"]);
  const other = buildCratioLead(lead({ course: { name: "Mini Course - Flyover", price: 2000, totalLessons: 2 } }));
  assert.deepEqual([other.courseFee, other.expectedRevenue, other.courseTenure], ["2000", "2000", "2 Hours"]);
  const none = buildCratioLead(lead({ course: null }));
  assert.ok(!("courseFee" in none) && !("priceOffered" in none) && !("courseApplicable" in none), "no price is invented when there is no course");
  assert.equal(buildCratioLead(lead({ course: { name: "X", price: 1999.6, totalLessons: 3 } })).courseFee, "2000");
});

test("Cratio payload: payment details are forwarded (id, order, amount, status, gateway, time)", () => {
  const p = buildCratioLead(lead());
  assert.deepEqual([p.paymentId, p.paymentOrderId, p.amountPaid, p.paymentStatus, p.paymentGateway, p.paidAt], ["pay_ABC123", "order_XYZ", "1000", "captured", "razorpay", "2026-11-29T09:00:00.000Z"]);
  assert.equal(p.amount, "1000");
});

test("Cratio payload: carries adName and serviceInterest (without them the CRM webhook creates no lead)", () => {
  const p = buildCratioLead(lead());
  assert.equal(p.adName, "Website Funnel - DP Paid");
  assert.equal(p.serviceInterest, "Beginner course- License No");
  assert.equal(buildCratioLead(lead({ course: null })).serviceInterest, "Driving course");
  assert.equal(p.locality, "Kasavanahalli");
});

test("Cratio payload: fields the customer cannot know are never sent", () => {
  const p = buildCratioLead(lead());
  for (const k of ["leadOwner", "customerIntent", "segmentation", "instructorName", "callDate", "discount", "refundAmount", "stateOfDlIssued", "carBuyingSelling", "adsetName", "conversionId"]) {
    assert.ok(!(k in p), `${k} must not be invented`);
  }
});

test("Cratio payload: empty values are omitted; unknown licence answers are not guessed", () => {
  const p = buildCratioLead(lead({ fourWheelerDl: null, twoWheelerDl: null, preferences: prefs({ transmission: "either", hasCar: null }), attribution: {} }));
  for (const k of ["fourWheelerDl", "twoWheelerDl", "vehicleType", "hasCar", "medium", "gclid"]) assert.ok(!(k in p), k);
  assert.equal(p.utm_source, "Website - Customer Web Funnel");
  assert.equal(p.utm_campaign, "Customer Web Funnel");
  assert.equal(p.campaignName, p.utm_campaign);
  assert.equal(p.leadStage, "DP Paid - Classes");
});

test("Cratio payload: keys can be renamed or removed per field from settings (no deploy)", () => {
  const p = buildCratioLead(lead(), { vehicleType: "Vehicle Type", hasCar: null, additionalNotes: "Additional Notes" });
  assert.equal(p["Vehicle Type"], "Manual Vehicle");
  assert.ok(!("vehicleType" in p) && !("hasCar" in p));
  assert.equal(p["Additional Notes"], "ADDITIONAL");
  assert.ok(!("additionalNotes" in p));
  assert.equal(p[DEFAULT_CRATIO_KEYS.leadStage], CRATIO_LEAD_STAGE);
});

test("Cratio reply: the lead id is read when the CRM returns one, and never invented", () => {
  assert.equal(extractCratioLeadId({ lead_id: 176625 }), "176625");
  assert.equal(extractCratioLeadId({ leadId: "L-9" }), "L-9");
  assert.equal(extractCratioLeadId({ data: { id: 42 } }), "42");
  assert.equal(extractCratioLeadId({ success: true }), null);
  assert.equal(extractCratioLeadId("ok"), null);
  assert.equal(extractCratioLeadId(null), null);
  assert.equal(extractCratioLeadId({ id: "x".repeat(200) })?.length, 64);
});

test("distance: metres between two points; 150 m is the same place", () => {
  assert.equal(SAME_PLACE_METRES, 150);
  assert.ok(distanceMetres(12.90549, 77.64331, 12.90561, 77.64309) < 40);
  assert.ok(Math.abs(distanceMetres(12.9, 77.6, 12.91, 77.6) - 1112) < 15);
  assert.ok(distanceMetres(12.9, 77.6, 13.0, 77.6) > 10000);
  assert.equal(distanceMetres(12.9, 77.6, 12.9, 77.6), 0);
});

// ───────────────────────── the payment page's breakdown ─────────────────────────
import { dpBreakdown } from "../_shared/dpFlow.ts";

test("breakdown: the down payment is taken now and adjusted against the course fee, so the balance is fee minus down payment", () => {
  assert.deepEqual(dpBreakdown(1000, 10000), { downPayment: 1000, courseFee: 10000, balance: 9000 });
  assert.deepEqual(dpBreakdown(1000, 2000), { downPayment: 1000, courseFee: 2000, balance: 1000 });
});

test("breakdown: never a negative balance; an unknown course fee shows no balance", () => {
  assert.equal(dpBreakdown(1000, 800).balance, 0);
  assert.equal(dpBreakdown(1000, 1000).balance, 0);
  for (const fee of [null, undefined, 0, -5, NaN]) assert.deepEqual(dpBreakdown(1000, fee), { downPayment: 1000, courseFee: null, balance: null });
  assert.equal(dpBreakdown(999.6, 10000).downPayment, 1000, "whole rupees");
});
