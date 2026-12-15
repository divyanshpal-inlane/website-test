// Cratio location, coordinates and instructor: all three must belong to ONE selection
// and ONE purchase. Two customers never share a location, and a deposit customer's
// instructor comes only from that customer's own enrollment.
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCratioRecord, buildDraft, readSyncSettings } from "../_shared/leadDraft.ts";
import { funnelRestRecord } from "../_shared/cratioFunnelRest.ts";
import { selectedPickup, crmPickupFields } from "../../../src/utils/locationLabel.js";
import { buildWebhookLead, sendReadyDrafts } from "../_shared/cratioSender.ts";
import { syncDrafts } from "../_shared/leadDraftStore.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const T0 = new Date("2026-12-14T10:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const iso = (min) => at(min).toISOString();
const page = (key, min) => ({ event_name: "page_viewed", occurred_at: iso(min), properties: { page_key: key } });
const SETTINGS = readSyncSettings({ mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) });
const leadRow = (o = {}) => ({ id: "lead1", name: "Asha", email: "a@b.co", phone10: "9000000001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), ...o });
const src = (o = {}) => ({ lead: leadRow(), events: [], bookings: [], shortages: [], callbacks: [], ...o });

const INDIRANAGAR = { label: "Indiranagar, Bengaluru, Karnataka, India", latitude: 12.9718915, longitude: 77.6411545 };
const HOODI = { label: "Hoodi, Bengaluru, Karnataka, India", latitude: 12.9938, longitude: 77.7158 };

const PAID_FULL = {
  id: "b1", status: "confirmed", course_id: "c1", course_name: "Comprehensive", total_amount: "10000",
  qualification: { licences: { "4W": { status: "dl" } } }, location_name: HOODI.label,
  latitude: HOODI.latitude, longitude: HOODI.longitude, created_at: iso(200),
};
const PAID_HALF = { ...PAID_FULL, installment_mode: "first_half", installment1_amount: "5000" };
const OPEN_HOLD = { id: "b1", status: "created", course_id: "c1", course_name: "Comprehensive", total_amount: "10000", created_at: iso(200) };
const PAID_DP = {
  id: "dp1", enrollment_id: "enr1", payment_status: "paid", service: "CLASSES_AND_RTO", licence_type: "LL",
  location_label: INDIRANAGAR.label, latitude: INDIRANAGAR.latitude, longitude: INDIRANAGAR.longitude,
  course_name: "Comprehensive", dp_amount: 1000, course_price: 10000, paid_at: iso(20),
};
const lesson = (o = {}) => ({ booking_id: "b1", date: "2026-12-20", start_time: "09:00:00", status: "booked", ...o });

// ───────── location and coordinates ─────────
test("two customers keep their own location and their own coordinates", () => {
  const a = buildDraft(src({ lead: leadRow({ id: "a" }), pickup: INDIRANAGAR }));
  const b = buildDraft(src({ lead: leadRow({ id: "b", phone10: "9000000002" }), pickup: HOODI }));
  assert.deepEqual([a.journey.location, a.journey.coords], [INDIRANAGAR.label, { lat: INDIRANAGAR.latitude, lng: INDIRANAGAR.longitude }]);
  assert.deepEqual([b.journey.location, b.journey.coords], [HOODI.label, { lat: HOODI.latitude, lng: HOODI.longitude }]);
});

test("a changed location changes the text and the coordinates together", () => {
  const first = buildDraft(src({ pickup: HOODI }));
  const second = buildDraft(src({ pickup: INDIRANAGAR }));
  assert.equal(first.journey.location, HOODI.label);
  assert.equal(second.journey.location, INDIRANAGAR.label);
  // never a mix of one selection's name and another selection's pin
  assert.deepEqual(second.journey.coords, { lat: INDIRANAGAR.latitude, lng: INDIRANAGAR.longitude });
});

test("the paid record owns the pickup: a later search cannot move a paid customer's pin", () => {
  const d = buildDraft(src({ pickup: INDIRANAGAR, bookings: [PAID_FULL] }));
  assert.equal(d.journey.location, HOODI.label);
  assert.deepEqual(d.journey.coords, { lat: HOODI.latitude, lng: HOODI.longitude });
});

test("the location text is kept in full, never shortened to an area or a default", () => {
  const d = buildDraft(src({ pickup: INDIRANAGAR, events: [{ event_name: "location_entered", occurred_at: iso(2), properties: { locality: "Indiranagar" } }] }));
  assert.equal(d.journey.location, INDIRANAGAR.label);
  assert.equal(funnelRestRecord(d, "abandoned")["Customer Location"], INDIRANAGAR.label);
});

test("bad or missing coordinates drop the pin but keep the place name", () => {
  const bad = buildDraft(src({ pickup: { label: "Indiranagar", latitude: 999, longitude: 77 } }));
  assert.deepEqual(bad.journey.coords, { lat: null, lng: null });
  const rec = buildCratioRecord(bad, "abandoned", SETTINGS).record;
  assert.equal(rec["Customer Location"], "Indiranagar");
  assert.ok(!("Latitude" in rec) && !("Longitude" in rec), "no half pin is ever sent");

  const textOnly = buildDraft(src({ events: [{ event_name: "location_entered", occurred_at: iso(2), properties: { locality: "HSR Layout" } }] }));
  assert.deepEqual([textOnly.journey.location, textOnly.journey.coords], ["HSR Layout", { lat: null, lng: null }]);
});

// ───────── instructor ─────────
test("full payment: the assigned instructor reaches the CRM field", () => {
  const d = buildDraft(src({ bookings: [PAID_FULL], lessons: [lesson({ instructor_name: "Ravi Kumar" })] }));
  assert.equal(d.selections.schedule.instructor, "Ravi Kumar");
  const rec = buildCratioRecord(d, "booking_paid", SETTINGS).record;
  assert.equal(rec["Instructor Name"], "Ravi Kumar");
});

test("50% payment: the assigned instructor reaches the CRM field", () => {
  const d = buildDraft(src({ bookings: [PAID_HALF], lessons: [lesson({ instructor_name: "Ravi Kumar" })] }));
  assert.equal(d.payment.mode, "first_half");
  assert.equal(buildCratioRecord(d, "booking_paid", SETTINGS).record["Instructor Name"], "Ravi Kumar");
});

test("an unrelated booking's instructor is never borrowed", () => {
  const d = buildDraft(src({ bookings: [PAID_FULL], lessons: [lesson({ booking_id: "b2", instructor_name: "Someone Else" })] }));
  assert.equal(d.selections.schedule, null);
  assert.ok(!("Instructor Name" in buildCratioRecord(d, "booking_paid", SETTINGS).record));
});

test("a deposit customer with no instructor stays unassigned", () => {
  const d = buildDraft(src({ shortages: [PAID_DP] }));
  assert.equal(d.selections.schedule, null);
  assert.ok(!("Instructor Name" in buildCratioRecord(d, "dp_paid", SETTINGS).record));
});

test("a deposit customer gets the instructor when Ops assigns it to their enrollment", () => {
  const d = buildDraft(src({ shortages: [PAID_DP], dpLessons: [{ enrollment_id: "enr1", date: "2026-12-21", start_time: "10:00:00", status: "booked", instructor_name: "Meena S" }] }));
  assert.equal(d.selections.schedule.instructor, "Meena S");
  assert.equal(buildCratioRecord(d, "dp_paid", SETTINGS).record["Instructor Name"], "Meena S");
  assert.equal(funnelRestRecord(d, "dp_paid")["Instructor Name"], "Meena S");
});

test("a deposit customer never borrows another enrollment's instructor", () => {
  const d = buildDraft(src({ shortages: [PAID_DP], dpLessons: [{ enrollment_id: "enr2", date: "2026-12-21", start_time: "10:00:00", status: "booked", instructor_name: "Someone Else" }] }));
  assert.equal(d.selections.schedule, null);
});

test("instructor reassignment shows the new name, not the old one", () => {
  const before = buildDraft(src({ bookings: [PAID_FULL], lessons: [lesson({ instructor_name: "Ravi Kumar" })] }));
  const after = buildDraft(src({ bookings: [PAID_FULL], lessons: [lesson({ instructor_name: "Meena S" })] }));
  assert.equal(before.selections.schedule.instructor, "Ravi Kumar");
  assert.equal(after.selections.schedule.instructor, "Meena S");
});

test("an expired hold does not name an instructor; a live hold does", () => {
  const live = buildDraft(src({ bookings: [{ ...OPEN_HOLD, holdActive: true }], lessons: [lesson({ status: "pending_payment", instructor_name: "Ravi Kumar" })] }));
  assert.equal(live.selections.schedule.instructor, "Ravi Kumar");
  const expired = buildDraft(src({ bookings: [{ ...OPEN_HOLD, holdActive: false }], lessons: [lesson({ status: "pending_payment", instructor_name: "Ravi Kumar" })] }));
  assert.equal(expired.selections.schedule, null);
});

// ───────── other flows ─────────
test("callback and abandoned leads carry the pickup and no instructor", () => {
  const callback = buildDraft(src({ pickup: INDIRANAGAR, callbacks: [{ reason: "no_preferred_slot", created_at: iso(6) }], events: [page("booking_schedule", 5)] }));
  assert.deepEqual([callback.journey.path, callback.journey.location, callback.selections.schedule], ["callback", INDIRANAGAR.label, null]);
  const rec = funnelRestRecord(callback, "callback_requested");
  assert.deepEqual([rec["Customer Location"], rec.Latitude, rec.Longitude], [INDIRANAGAR.label, INDIRANAGAR.latitude, INDIRANAGAR.longitude]);

  const abandoned = buildDraft(src({ pickup: INDIRANAGAR, events: [page("booking_plan", 1)] }));
  const rest = funnelRestRecord(abandoned, "abandoned");
  assert.deepEqual([rest["Customer Location"], rest.Latitude, rest.Longitude, rest["Instructor Name"]], [INDIRANAGAR.label, INDIRANAGAR.latitude, INDIRANAGAR.longitude, undefined]);
});

test("the REST record keeps the Cratio field names for location, pin and instructor", () => {
  const d = buildDraft(src({ bookings: [PAID_FULL], lessons: [lesson({ instructor_name: "Ravi Kumar" })] }));
  const rec = funnelRestRecord(d, "booking_paid");
  assert.deepEqual([rec["Customer Location"], rec.Latitude, rec.Longitude, rec["Instructor Name"]], [HOODI.label, HOODI.latitude, HOODI.longitude, "Ravi Kumar"]);
});

// ───────── refresh an already sent paid lead ─────────
function world({ extra = {}, settings = { mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) } } = {}) {
  return createFakeFunnelDb({
    app_settings: [{ key: "cratio_lead_sync", value: settings }],
    funnel_leads: [{ id: "lead1", name: "Asha", email: "", phone_normalized: "9000000001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5) }],
    lead_events: [{ id: "e1", lead_id: "lead1", event_name: "page_viewed", occurred_at: iso(1), properties: { page_key: "booking_plan" } }],
    Learner: [{ id: "l1", phone: "9000000001" }],
    Courses: [{ id: "c1", name: "Comprehensive", price: 10000, total_lessons: 10 }],
    Instructor: [],
    funnel_lead_drafts: [],
    ...extra,
  });
}

test("a paid course picks up its enrollment-linked instructor without borrowing from another booking", async () => {
  const db = world({ extra: {
    booking: [{ ...PAID_FULL, learner_id: "l1", payment_enrollment_id: "paid-enrollment" }],
    Instructor: [{ id_instructor: "right", name: " Meena Rao " }, { id_instructor: "wrong", name: "Unrelated Instructor" }],
    Schedule: [
      { ...lesson(), booking_id: "other-booking", enrollment_id: "paid-enrollment", instructor_id: "wrong" },
      { ...lesson(), booking_id: null, enrollment_id: "paid-enrollment", instructor_id: "right", status: "completed" },
    ],
  } });
  await syncDrafts({ client: db.client, now: () => at(30) });
  const row = db.tables.funnel_lead_drafts[0];
  assert.equal(row.draft.selections.schedule.instructor, "Meena Rao");
  const rest = funnelRestRecord(row.draft, "booking_paid");
  assert.equal(rest["Instructor Name"], "Meena Rao");
  assert.match(rest["Additional Notes"], /Instructor: Meena Rao/);
});

test("slot callback keeps the chosen course and updates an earlier lead by Form ID", async () => {
  const db = world({ settings: { mode: "shadow", enabled_from: iso(-1000), wait_minutes: 60,
    send: { enabled: true, all_phones: true, cases: ["unknown"] } } });
  await syncDrafts({ client: db.client, now: () => at(70) });
  const row = db.tables.funnel_lead_drafts[0];
  Object.assign(row, { state: "sent", end_reason: "abandoned", payload: { reason: "abandoned", record: {} }, history: [{ state: "sent", reason: "abandoned", http: 200 }] });
  db.tables.funnel_callback_requests.push({ lead_id: "lead1", reason: "no_preferred_slot", created_at: iso(71), answers: { booking_context: { courseId: "c1", startDate: "2026-12-20" } } });
  db.tables.funnel_leads[0].last_activity_at = iso(72);
  await syncDrafts({ client: db.client, now: () => at(73) });
  assert.equal(row.state, "ready");
  assert.equal(row.end_reason, "callback_requested");
  const payload = buildWebhookLead(row.draft, row.end_reason, SETTINGS.send, iso(73), "CALL BACK");
  assert.match(payload.nextFollowUpNotes, /Comprehensive starting 2026-12-20/);
  assert.equal(payload.name, "Asha");
  const writes = [];
  const result = await sendReadyDrafts({ client: db.client, callbackPhone: row.phone10, restOnly: true,
    now: () => at(74), env: k => k.endsWith("FIELDS") ? undefined : "https://mock.invalid",
    fetchFn: async (_, opts) => {
      const body = JSON.parse(opts.body);
      if (body.filters) return Response.json({ data: body.filters[0].field === "Mobile Number" ? [
        { "Form ID": "F-original", "Mobile Number": row.phone10, "Lead Source": "Website - Customer Web Funnel" },
      ] : [] });
      writes.push(body);
      return Response.json({ "Form ID": "F-original", action: "updated" });
    } });
  assert.equal(result.sent, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]["Form ID"], "F-original");
  assert.equal(writes[0]["Lead Stage"], "CALL BACK");
  assert.match(writes[0]["Additional Notes"], /Comprehensive/);
});

test("a paid lead sent without an instructor is refreshed in place once Ops assigns one", async () => {
  const db = world({ extra: { booking: [{ ...PAID_FULL, learner_id: "l1" }] } });
  const run = (min) => syncDrafts({ client: db.client ?? db, now: () => at(min) });
  await run(210);
  const sent = db.tables.funnel_lead_drafts[0];
  assert.equal(sent.end_reason, "booking_paid");
  assert.ok(!("Instructor Name" in sent.payload.record), "nothing to send yet");
  Object.assign(sent, { state: "sent", cratio_form_id: "F-1", payload_hash: "h1" });

  db.tables.Schedule.push({ id: "s1", booking_id: "b1", instructor_id: "i1", date: "2026-12-22", start_time: "09:00:00", status: "booked" });
  db.tables.Instructor.push({ id_instructor: "i1", name: "Meena S" });
  db.tables.funnel_leads[0].last_activity_at = iso(220);
  const after = await run(221);

  assert.equal(after.changed, 1);
  const rows = db.tables.funnel_lead_drafts;
  assert.equal(rows.length, 1, "one lead per customer: the update reuses the row");
  assert.equal(rows[0].phone10, "9000000001");
  assert.equal(rows[0].state, "ready", "the update is queued for the REST route that owns the Form ID");
  assert.equal(rows[0].payload.record["Instructor Name"], "Meena S");
  assert.equal(rows[0].payload.record["Customer Location"], HOODI.label);
  assert.match(rows[0].history.at(-1).note, /UPDATE lead/);
});

test("Google selection keeps the exact suggestion and both coordinates through the webhook", () => {
  const p = selectedPickup({ name: "Hoodi", formatted_address: "Bengaluru",
    geometry: { location: { lat: () => HOODI.latitude, lng: () => HOODI.longitude } } }, { value: HOODI.label });
  const fields = crmPickupFields(p);
  const draft = buildDraft(src({ bookings: [PAID_HALF], lessons: [lesson({ instructor_name: "Ravi" })] }));
  const sent = buildWebhookLead(draft, "booking_paid", SETTINGS.send, iso(210));
  assert.equal(p.locationName, HOODI.label);
  assert.equal(sent.customerLocation, fields.customerLocation);
  assert.equal(sent.locality, HOODI.label);
  assert.equal(sent.latitude, fields.latitude);
  assert.equal(sent.longitude, fields.longitude);
  assert.equal(sent.instructorName, "Ravi");
  assert.equal(selectedPickup({ name: "Missing pin" }, { value: "Unresolved" }), null);
});

test("a new selection does not inherit the previous unpaid hold's instructor", () => {
  const d = buildDraft(src({ pickup: INDIRANAGAR, bookings: [{ ...PAID_FULL, status: "created", holdActive: true }],
    lessons: [lesson({ status: "pending_payment", instructor_name: "Old teacher" })] }));
  assert.equal(d.journey.location, INDIRANAGAR.label);
  assert.equal(d.selections.schedule, null);
});

test("a rounded deposit restores exact coordinates only for the original selection", () => {
  const rounded = { ...PAID_DP, latitude: 12.971892, longitude: 77.641155 };
  const d = buildDraft(src({ pickup: INDIRANAGAR, shortages: [rounded] }));
  assert.deepEqual(d.journey.coords, { lat: INDIRANAGAR.latitude, lng: INDIRANAGAR.longitude });
  const other = buildDraft(src({ pickup: HOODI, shortages: [rounded] }));
  assert.deepEqual(other.journey.coords, { lat: rounded.latitude, lng: rounded.longitude });
});

test("Ops assignment without a learner visit updates only the captured DP's existing Cratio Form ID", async () => {
  const db = world({ settings: { mode: "shadow", enabled_from: iso(-1000), wait_minutes: 60,
      send: { enabled: true, dry_run: false, cases: ["ll", "dl", "none"], all_phones: true } },
    extra: {
      funnel_instructor_shortages: [{ ...PAID_DP, enrollment_id: undefined, lead_id: "lead1", phone_normalized: "9000000001" }],
      funnel_dp_payments: [{ shortage_id: "dp1", enrollment_id: "new", status: "captured" },
        { shortage_id: "dp1", enrollment_id: "wrong", status: "failed" }],
      Instructor: [{ id_instructor: "i1", name: "Meena" }, { id_instructor: "i2", name: "Ravi" }],
      Schedule: [{ ...lesson(), enrollment_id: "wrong", instructor_id: "i2" }],
    } });
  const client = db.client ?? db;
  const run = (min) => syncDrafts({ client, now: () => at(min) });
  await run(30);
  const row = () => db.tables.funnel_lead_drafts[0];
  assert.equal(row().draft.selections.schedule, null);
  Object.assign(row(), { state: "sent", cratio_form_id: "F-7" });
  db.tables.Schedule.push({ ...lesson(), enrollment_id: "new", instructor_id: "i1" });
  assert.equal((await run(46)).changed, 1);
  assert.equal(row().draft.selections.schedule.instructor, "Meena");
  assert.equal(row().draft.payment.amount, 1000);
  const writes = [];
  const deps = { client, now: () => at(47), env: (k) => k.endsWith("FIELDS") ? undefined : "https://mock.invalid",
    fetchFn: async (_, opts) => {
      const body = JSON.parse(opts.body);
      if (body.filters) return Response.json({ data: body.filters[0].field === "Form ID" ?
        [{ "Form ID": "F-7", "Mobile Number": "9000000001" }] : [] });
      writes.push(body);
      return Response.json({ "Form ID": "F-7" });
    } };
  await sendReadyDrafts(deps);
  assert.equal(writes.length, 0, "a create-only webhook must never receive the update");
  assert.equal((await sendReadyDrafts({ ...deps, restOnly: true })).sent, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]["Form ID"], "F-7");
  assert.equal(writes[0]["Instructor Name"], "Meena");
  assert.equal(writes[0]["Customer Location"], INDIRANAGAR.label);
  assert.equal((await run(64)).changed, 0);
  assert.equal(row().state, "sent");
  db.tables.Schedule[1].instructor_id = "i2";
  await run(81);
  assert.equal(row().payload.record["Instructor Name"], "Ravi");
  assert.equal(db.tables.funnel_lead_drafts.length, 1);
});
