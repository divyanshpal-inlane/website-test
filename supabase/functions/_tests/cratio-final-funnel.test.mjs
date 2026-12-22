import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDraft, decide } from "../_shared/leadDraft.ts";
import { createFunnelRestClient, funnelRestRecord, CUSTOMER_FUNNEL_SOURCE } from "../_shared/cratioFunnelRest.ts";
import { sendReadyDrafts } from "../_shared/cratioSender.ts";
import { buildLeadFromRules } from "../_shared/leadMapping.ts";
import { syncLead } from "../_shared/leadDraftStore.ts";
import { readSyncSettings } from "../_shared/leadDraft.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const at = (minute) => new Date(Date.UTC(2026, 11, 11, 0, minute));
const iso = (minute) => at(minute).toISOString();
const entry = { id: "lead1", name: "Test customer", phone10: "9000099001", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(12) };
const callback = [{ reason: "2w_other_state", preferred_time: "evening", created_at: iso(2), updated_at: iso(3) }];
const booking = (licence) => [{ id: "b1", status: "confirmed", qualification: { licences: { "4W": { status: licence } } }, course_name: "Beginner", total_amount: 10000, paid_at: iso(10) }];
const deposit = (licence) => [{ id: "d1", payment_status: "paid", licence_type: licence === "none" ? null : licence.toUpperCase(), service: licence === "none" ? "CLASSES_AND_RTO" : "CLASSES_ONLY", dp_amount: 1000, course_name: "Beginner", course_price: 10000, paid_at: iso(10) }];
const evt = (name, minute, properties) => ({ event_name: name, occurred_at: iso(minute), properties });
const make = (overrides = {}) => ({ lead: entry, events: [evt("page_viewed", 1, { page_key: "booking_schedule" })], bookings: [], shortages: [], callbacks: [], ...overrides });

for (const [label, overrides, expected] of [
  ["callback and exit", { callbacks: callback }, "CALL BACK"],
  ["callback followed by full payment", { callbacks: callback, bookings: booking("dl") }, "CLOSED WON"],
  ["callback followed by classes deposit", { callbacks: callback, shortages: deposit("dl") }, "DP Paid - Classes"],
  ["4W DL schedule and course payment", { bookings: booking("dl") }, "CLOSED WON"],
  ["4W LL schedule and course payment", { bookings: booking("ll") }, "CLOSED WON"],
  ["unavailable schedule and deposit", { shortages: deposit("ll") }, "DP Paid - Classes"],
  ["No Licence callback", { callbacks: callback, events: [evt("dl_status_selected", 1, { dl_status: "4W_none" })] }, "CALL BACK"],
  ["No Licence full payment", { bookings: booking("none") }, "CLOSED WON"],
  ["No Licence LL/DL deposit", { shortages: deposit("none") }, "DP Paid - LL/DL"],
  ["first installment, 4W DL holder", { bookings: [{ ...booking("dl")[0], installment_mode: "first_half", installment1_amount: 5000 }] }, "50% PAYMENT DONE"],
  ["first installment, 4W LL holder", { bookings: [{ ...booking("ll")[0], installment_mode: "first_half", installment1_amount: 5000 }] }, "50% PAYMENT DONE"],
  ["first installment, No Licence", { bookings: [{ ...booking("none")[0], installment_mode: "first_half", installment1_amount: 5000 }] }, "50% PAYMENT DONE"],
  ["first installment after a callback", { callbacks: callback, bookings: [{ ...booking("dl")[0], installment_mode: "first_half", installment1_amount: 5000 }] }, "50% PAYMENT DONE"],
  ["failed payment", { events: [evt("payment_failed", 2, {})] }, undefined],
]) {
  test(label, () => {
    const source = make(overrides);
    const draft = buildDraft(source);
    const { endReason } = decide(source, draft, { waitMinutes: 60 }, at(13));
    const lead = funnelRestRecord(draft, endReason);
    assert.equal(lead["Lead Stage"], expected);
    assert.equal(lead["Lead Source"], CUSTOMER_FUNNEL_SOURCE);
    if (overrides.callbacks) assert.match(lead["Customer Path"], /Callback requested[\s\S]+Callback time selected/);
  });
}

test("DP draft webhooks and REST use the same source and campaign without rewriting attribution", () => {
  for (const [source, campaign, expectedSource, expectedCampaign] of [
    ["direct", "direct", "Website - Customer Web Funnel", "Customer Web Funnel"],
    [null, "", "Website - Customer Web Funnel", "Customer Web Funnel"],
    ["google", "winter", "google", "winter"],
    ["facebook", " Direct ", "facebook", "Customer Web Funnel"],
  ]) {
    const lead = { ...entry, utm_source: source, utm_campaign: campaign };
    const draft = buildDraft(make({ lead, shortages: deposit("ll") }));
    const webhook = buildLeadFromRules(draft, "dp_paid", { stage: "DP Paid - Classes", nowIso: iso(12) });
    const rest = funnelRestRecord(draft, "dp_paid");
    assert.deepEqual([webhook.utm_source, rest.Source], [expectedSource, expectedSource]);
    assert.deepEqual([webhook.utm_campaign, webhook.campaignName, rest["Campaign Name"]], [expectedCampaign, expectedCampaign, expectedCampaign]);
    assert.deepEqual([draft.attribution.source, draft.attribution.campaign], [source, campaign]);
  }
});

test("LL-only and LL+DL survive full payment and deposit in both CRM payloads", () => {
  for (const [code, expected] of [["rto_4w_ll", "4W LL+Classes"], ["rto_4w_ll_dl", "4W DL+LL +Classes"]]) {
    for (const [reason, source] of [
      ["booking_paid", make({ bookings: [{ ...booking("none")[0], rto_lines: [{ code }] }] })],
      ["dp_paid", make({ shortages: [{ ...deposit("none")[0], licence: { serviceCode: code } }] })],
    ]) {
      const draft = buildDraft(source);
      const rest = funnelRestRecord(draft, reason);
      const payload = buildLeadFromRules(draft, reason, { stage: rest["Lead Stage"], nowIso: iso(12) });
      assert.equal(rest["Service Type"], expected);
      assert.equal(payload.serviceType, expected);
      assert.equal(rest["Lead Stage"], reason === "dp_paid" ? "DP Paid - LL/DL" : "CLOSED WON");
      if (reason === "dp_paid" && code === "rto_4w_ll") {
        assert.match(rest["Additional Notes"], /Licence service: 4W LL only\./);
        assert.match(payload.additionalNotes, /Licence service: 4W LL only\./);
      }
    }
  }
});

test("LL-only purchase sends ONE combined price in every Cratio price field", () => {
  const draft = buildDraft(make({ bookings: [{ ...booking("none")[0], total_amount: 11000,
    course_price: 10000, rto_lines: [{ code: "rto_4w_ll" }] }] }));
  const rest = funnelRestRecord(draft, "booking_paid");
  const payload = buildLeadFromRules(draft, "booking_paid", { stage: rest["Lead Stage"], nowIso: iso(12) });
  assert.deepEqual([payload.courseFee, payload.expectedRevenue, payload.priceOffered], ["11000", "11000", "11000"]);
  assert.deepEqual([rest["Course Fee"], rest["Expected Revenue"], rest["Price Offered"]], [11000, 11000, 11000]);
  assert.equal(payload.serviceType, "4W LL+Classes");
  assert.match(payload.nextFollowUpNotes, /4W classes \+ learner’s licence only.*Booking total: Rs 11000 \(course fee Rs 10000\)/);
});

test("a direct full payment keeps its existing Cratio mapping", () => {
  const lead = { ...entry, utm_source: "direct", utm_campaign: "direct" };
  const draft = buildDraft(make({ lead, bookings: booking("dl") }));
  const payload = buildLeadFromRules(draft, "booking_paid", { stage: "CLOSED WON", nowIso: iso(12) });
  const rest = funnelRestRecord(draft, "booking_paid");
  assert.deepEqual([payload.utm_source, payload.utm_campaign, rest["Campaign Name"]], ["direct", "direct", "direct"]);
  assert.ok(!("Source" in rest));
});

test("drop-off waits for inactivity, clears on payment, and retains the earlier steps", async () => {
  const lead = { ...entry, phone_normalized: entry.phone10 };
  const db = createFakeFunnelDb({ funnel_leads: [lead], Learner: [{ id: "l1", phone: entry.phone10 }],
    lead_events: [{ ...evt("page_viewed", 12, { page_key: "booking_review" }), lead_id: lead.id }] });
  const settings = readSyncSettings({ mode: "shadow", enabled_from: iso(0), wait_minutes: 60 });
  await syncLead(db.client, lead, settings, at(25));
  assert.equal(db.tables.funnel_lead_drafts[0].draft.tracking.dropOff, null);
  await syncLead(db.client, lead, settings, at(75));
  assert.match(db.tables.funnel_lead_drafts[0].draft.tracking.dropOff, /booking_review/);
  db.tables.booking.push({ ...booking("ll")[0], learner_id: "l1", created_at: iso(80), updated_at: iso(90), paid_at: iso(90) });
  await syncLead(db.client, lead, settings, at(91));
  const row = db.tables.funnel_lead_drafts[0];
  const record = funnelRestRecord(row.draft, row.end_reason);
  assert.equal(record["Drop Off Stage"], null);
  assert.equal(record["Lead Stage"], "CLOSED WON");
  assert.match(record["Customer Path"], /booking_review[\s\S]+Booking payment completed/);
});

test("cron delivers a scoped No Licence draft by REST once and never falls back to a webhook", async () => {
  const source = make({ shortages: deposit("none") });
  const draft = buildDraft(source);
  const db = createFakeFunnelDb({
    app_settings: [{ key: "cratio_lead_sync", value: { send: { enabled: true, cases: ["none"], phone_prefixes: ["9000099"] } } }],
    funnel_lead_drafts: [{ phone10: draft.phone10, state: "ready", end_reason: "dp_paid", draft }],
  });
  const fields = [];
  const deps = { client: db.client, restOnly: true, now: () => at(20), env: () => undefined, fetchFn: async () => assert.fail("missing credentials must not make an API request") };
  assert.equal((await sendReadyDrafts(deps)).sent, 0);
  deps.env = (name) => ({ CRATIO_REST_BASE_URL: "https://crm.example", CRATIO_REST_API_KEY: "test-key" })[name];
  deps.fetchFn = async (_url, request) => {
    const body = JSON.parse(request.body);
    if (body.displayfields) return Response.json({ data: [] });
    fields.push(body);
    return Response.json({ "Form ID": "form-2", action: "created" }, { status: 201 });
  };
  assert.equal((await sendReadyDrafts(deps)).sent, 1);
  assert.equal((await sendReadyDrafts(deps)).sent, 0);
  assert.equal(fields.length, 1);
  assert.equal(fields[0]["Lead Stage"], "DP Paid - LL/DL");
});

test("REST creates once, updates the same ID, and preserves the paid stage on retry", async () => {
  let existing;
  const writes = [];
  const send = createFunnelRestClient("https://crm.example", "test-key", async (_url, request) => {
    const body = JSON.parse(request.body);
    if (body.displayfields) {
      const matches = existing && body.filters.every(({ field, value }) => existing[field] === value);
      return Response.json({ data: matches ? [existing] : [] });
    }
    writes.push(body);
    existing = { ...existing, ...body, "Form ID": "form-1" };
    return Response.json({ "Form ID": "form-1", action: body["Form ID"] ? "updated" : "created" }, { status: body["Form ID"] ? 200 : 201 });
  });
  const enquiry = funnelRestRecord(buildDraft(make({ callbacks: callback })), "callback_requested");
  const paid = funnelRestRecord(buildDraft(make({ callbacks: callback, bookings: booking("dl") })), "booking_paid");
  assert.equal((await send(enquiry)).kind, "ok");
  assert.equal((await send(paid, "form-1")).kind, "ok");
  assert.equal((await send(enquiry, "form-1")).kind, "ok");
  assert.equal(writes.filter((body) => !body["Form ID"]).length, 1);
  assert.equal(writes[1]["Lead Stage"], "CLOSED WON");
  assert.equal(writes[2]["Lead Stage"], undefined);
  assert.match(existing["Customer Path"], /Callback requested[\s\S]+Booking payment completed/);
});

test("Cratio price fields: one combined number; unknown total falls back to the course price; no discount or refund is sent", () => {
  const paid = buildDraft(make({ bookings: [{ ...booking("none")[0], total_amount: 11000, course_price: 7000, rto_lines: [{ code: "rto_4w_ll_dl" }] }] }));
  const webhook = buildLeadFromRules(paid, "booking_paid", { stage: "CLOSED WON", nowIso: iso(12) });
  assert.deepEqual([webhook.courseFee, webhook.expectedRevenue, webhook.priceOffered], ["11000", "11000", "11000"]);
  const rest = funnelRestRecord(paid, "booking_paid");
  for (const key of Object.keys({ ...webhook, ...rest })) assert.doesNotMatch(key, /discount|refund/i, key);
  assert.match(String(webhook.additionalNotes), /Rs 7000/, "the itemised course amount stays in Additional Notes");
  const browsing = buildDraft(make({ events: [evt("course_selected", 2, { course_id: "c1", course_price: 7000 })] }));
  const early = buildLeadFromRules(browsing, "abandoned", { stage: "", nowIso: iso(12) });
  assert.deepEqual([early.courseFee, early.expectedRevenue, early.priceOffered], [early.courseFee, early.courseFee, early.courseFee]);
});

test("50% payment: every price field holds the FULL total, amountPaid the first half, amountDue the balance; full payment sends no due", () => {
  const half = buildDraft(make({ bookings: [{ ...booking("dl")[0], total_amount: 6500, installment_mode: "first_half", installment1_amount: 3250 }] }));
  const lead = buildLeadFromRules(half, "booking_paid", { stage: "50% PAYMENT DONE", nowIso: iso(12) });
  assert.deepEqual([lead.courseFee, lead.expectedRevenue, lead.priceOffered], ["6500", "6500", "6500"]);
  assert.deepEqual([lead.amountPaid, lead.amountDue, lead.leadStage], ["3250", "3250", "50% PAYMENT DONE"]);
  const full = buildDraft(make({ bookings: [{ ...booking("dl")[0], total_amount: 6500 }] }));
  const paid = buildLeadFromRules(full, "booking_paid", { stage: "CLOSED WON", nowIso: iso(12) });
  assert.deepEqual([paid.courseFee, paid.amountPaid, paid.amountDue ?? ""], ["6500", "6500", ""]);
});

for (const reasonCode of ["2w_other_state"]) {
  test(`${reasonCode} callback (no 4W + 2W licence from another state): no money is taken, so no price field is sent (even if a course was viewed)`, () => {
    const source = make({ callbacks: [{ reason: reasonCode, preferred_time: "evening", created_at: iso(2), updated_at: iso(3) }],
      events: [evt("dl_status_selected", 1, { dl_status: "4W_none" }), evt("course_selected", 1, { course_id: "c1", course_price: 3000 }),
        evt("rto_services_changed", 1, { service: "CLASSES_AND_RTO", course_price: 3000, rto_total: 0, total: 3000 })],
      eventCourse: { id: "c1", name: "Mini", price: 3000, lessons: 4 }, quotedOffer: 3000 });
    const draft = buildDraft(source);
    const webhook = buildLeadFromRules(draft, "callback_requested", { stage: "CALL BACK", nowIso: iso(12) });
    const rest = funnelRestRecord(draft, "callback_requested");
    for (const field of ["courseFee", "expectedRevenue", "priceOffered"]) assert.equal(webhook[field] ?? "", "", field);
    for (const label of ["Course Fee", "Expected Revenue", "Price Offered"]) assert.equal(rest[label], undefined, label);
    assert.equal(webhook.leadStage, "CALL BACK");
    assert.doesNotMatch(String(webhook.additionalNotes), /Rs 3000/);
  });
}

test("a slot callback keeps its quote; a callback followed by payment keeps the paid total", () => {
  const slot = buildDraft(make({ callbacks: [{ reason: "no_preferred_slot", preferred_time: "evening", created_at: iso(2), updated_at: iso(3) }],
    events: [evt("course_selected", 1, { course_id: "c1", course_price: 7000 })], eventCourse: { id: "c1", name: "Beginner", price: 7000, lessons: 10 } }));
  assert.equal(buildLeadFromRules(slot, "callback_requested", { stage: "CALL BACK", nowIso: iso(12) }).expectedRevenue, "7000");
  const mixed = buildDraft(make({ callbacks: [
    { reason: "2w_other_state", created_at: iso(2) }, { reason: "no_preferred_slot", created_at: iso(3) }],
    events: [evt("course_selected", 1, { course_id: "c1", course_price: 7000 })], eventCourse: { id: "c1", name: "Beginner", price: 7000, lessons: 10 } }));
  assert.equal(buildLeadFromRules(mixed, "callback_requested", { stage: "CALL BACK", nowIso: iso(12) }).expectedRevenue, "7000", "a customer who can still buy keeps the quote");
  const paid = buildDraft(make({ callbacks: [{ reason: "2w_other_state", created_at: iso(2) }], bookings: [{ ...booking("dl")[0], total_amount: 11000 }] }));
  assert.equal(buildLeadFromRules(paid, "booking_paid", { stage: "CLOSED WON", nowIso: iso(12) }).expectedRevenue, "11000");
});

test("outside our area: nothing can be bought, so no price field is sent", () => {
  const draft = buildDraft(make({ events: [evt("course_selected", 1, { course_id: "c1", course_price: 7000 }), evt("page_viewed", 2, { page_key: "booking_not_in_area" })],
    eventCourse: { id: "c1", name: "Beginner", price: 7000, lessons: 10 } }));
  const stage = funnelRestRecord(draft, "outside_area")["Lead Stage"];
  assert.equal(stage, "OUT OF BANGALORE");
  const webhook = buildLeadFromRules(draft, "outside_area", { stage, nowIso: iso(12) });
  assert.equal(webhook.leadStage, "OUT OF BANGALORE");
  for (const field of ["courseFee", "expectedRevenue", "priceOffered", "courseApplicable", "courseTenure"]) assert.equal(webhook[field] ?? "", "", field);
  assert.doesNotMatch(String(webhook.dropOffStage ?? ""), /Not dropped off/, "leaving the area is still a drop-off");
});

test("no 4W + no 2W callback is an ordinary purchase path, so it keeps its price like no 4W + 2W from this state", () => {
  const draft = buildDraft(make({ callbacks: [{ reason: "no_4w_no_2w", preferred_time: "evening", created_at: iso(2), updated_at: iso(3) }],
    events: [evt("dl_status_selected", 1, { dl_status: "4W_none" })], eventCourse: { id: "c1", name: "Beginner", price: 7000, lessons: 10 } }));
  assert.equal(buildLeadFromRules(draft, "callback_requested", { stage: "CALL BACK", nowIso: iso(12) }).expectedRevenue, "7000");
});

test("a first-50% booking never says \"Paid in full\" in Additional Notes; a full payment still does", () => {
  const half = buildDraft(make({ bookings: [{ ...booking("none")[0], total_amount: 11000, installment_mode: "first_half", installment1_amount: 5500 }] }));
  const note = String(buildLeadFromRules(half, "booking_paid", { stage: "50% PAYMENT DONE", nowIso: iso(12) }).additionalNotes);
  assert.match(note, /Paid the first 50%/);
  assert.doesNotMatch(note, /Paid in full/);
  assert.ok(note.includes("Paid Rs 5500 now (first half), Rs 5500 due"));
  const full = buildDraft(make({ bookings: [{ ...booking("none")[0], total_amount: 11000 }] }));
  assert.match(String(buildLeadFromRules(full, "booking_paid", { stage: "CLOSED WON", nowIso: iso(12) }).additionalNotes), /Paid in full/);
});

test("every Cratio webhook field we have data for is sent under the key the CRM maps (Campaign Content uses utm_content)", () => {
  const paid = buildDraft(make({ attribution: undefined, lead: { ...entry, utm_source: "InstagramAds", utm_medium: "paid", utm_campaign: "Feb", utm_content: "MetaToWebsite" }, bookings: [{ ...booking("none")[0], total_amount: 11000, rto_lines: [{ code: "rto_4w_ll_dl" }], installment_mode: "first_half", installment1_amount: 5500 }] }));
  const lead = buildLeadFromRules(paid, "booking_paid", { stage: "50% PAYMENT DONE", nowIso: iso(12) });
  const mappedKeys = ["name", "phone", "email", "leadStage", "leadSource", "utm_source", "utm_campaign", "utm_content", "utm_medium", "adName", "leadDate", "customerLocation", "latitude", "longitude", "fourWheelerDl", "twoWheelerDl", "stateOfDlIssued", "courseApplicable", "priceOffered", "courseFee", "additionalNotes", "dropOffStage", "customerPath", "serviceType", "expectedRevenue", "nextFollowUpNotes", "instructorName", "callDate", "amountPaid", "amountDue"];
  for (const key of ["name", "phone", "leadStage", "leadSource", "adName", "leadDate", "serviceType", "callDate", "amountPaid", "amountDue", "courseFee", "expectedRevenue", "priceOffered", "utm_source", "utm_campaign", "utm_medium", "utm_content"]) {
    assert.ok(key in lead && lead[key] !== "", key + " must be sent");
    assert.ok(mappedKeys.includes(key), key + " must be a key the CRM maps");
  }
  assert.equal(lead.utm_content, "MetaToWebsite");
});

test("I'll get my own LL: a CALL BACK lead with the course and licence info, no price, service type 4W learning, and a clear note", () => {
  const draft = buildDraft(make({
    callbacks: [{ reason: "own_ll", preferred_time: null, created_at: iso(2), updated_at: iso(3) }],
    events: [evt("dl_status_selected", 1, { dl_status: "4W_none" }), evt("course_selected", 1, { course_id: "c1", course_price: 7000 })],
    eventCourse: { id: "c1", name: "Comprehensive/Beginner's course", price: 7000, lessons: 10 }, quotedOffer: 7000 }));
  const rest = funnelRestRecord(draft, "callback_requested");
  const webhook = buildLeadFromRules(draft, "callback_requested", { stage: rest["Lead Stage"], nowIso: iso(12) });
  assert.equal(webhook.leadStage, "CALL BACK");
  assert.equal(webhook.fourWheelerDl, "no");
  assert.equal(webhook.courseApplicable, "Beginner course- License Yes");
  assert.equal(webhook.serviceType, "4W learning");
  for (const field of ["courseFee", "expectedRevenue", "priceOffered"]) assert.equal(webhook[field] ?? "", "", field + ": no money is taken at this step");
  assert.match(String(webhook.additionalNotes), /own learner's licence/);
  assert.match(String(webhook.nextFollowUpNotes), /arrange their own learner's licence/);
  assert.doesNotMatch(String(webhook.additionalNotes), /Rs 7000/);
});
