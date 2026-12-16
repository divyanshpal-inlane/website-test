// JSON -> Cratio lead: every place in the customer's JSON is accounted for, the rules are readable and changeable without code,
// and the default rules give the lead the funnel sends today.
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDraft, readSendSettings, readSyncSettings } from "../_shared/leadDraft.ts";
import { COVERAGE, DEFAULT_RULES, buildLeadFromRules, effectiveRules, mappingTable, renderTemplate } from "../_shared/leadMapping.ts";
import { buildWebhookLead, sendReadyDrafts } from "../_shared/cratioSender.ts";

const T0 = new Date("2026-12-07T10:00:00Z");
const iso = (min) => new Date(T0.getTime() + min * 60_000).toISOString();
const page = (key, min) => ({ event_name: "page_viewed", occurred_at: iso(min), properties: { page_key: key } });

// a draft in which EVERY place of the JSON has a value
const FULL = buildDraft({
  lead: { id: "lead1", name: "Asha Testing", email: "a@b.co", phone10: "9000099101", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5), locality: "HSR", utm_source: "google", utm_medium: "cpc", utm_campaign: "winter", utm_content: "ad1", utm_term: "driving", gclid: "G1" },
  events: [
    { event_name: "location_entered", occurred_at: iso(1), properties: { locality: "HSR Layout", serviceable: true } },
    { event_name: "dl_status_selected", occurred_at: iso(2), properties: { dl_status: "4W_dl" } },
    page("booking_schedule", 3),
    { event_name: "availability_problem", occurred_at: iso(4), properties: { scenario: "none" } },
    { event_name: "expert_contact_requested", occurred_at: iso(4), properties: {} },
    { event_name: "payment_failed", occurred_at: iso(4), properties: {} },
  ],
  bookings: [{
    id: "b1", status: "confirmed", course_id: "c1", course_name: "Mini Course - Flyover", total_amount: "4000", installment_mode: "first_half", installment1_amount: "2000",
    qualification: { licences: { "4W": { status: "dl" } } }, rto_lines: [{ code: "rto_4w_ll_dl" }], two_wheeler_answer: { has: true, sameState: true }, location_name: "HSR Layout",
    learner_preferences: { startDate: "2026-12-15", flexible: false, cells: [{ day: 1, band: "9-12" }, { day: 3, band: "18-21" }] },
  }],
  shortages: [],
  callbacks: [{ reason: "no_preferred_slot", preferred_time: "evening" }],
  lessons: [{ booking_id: "b1", date: "2026-12-15", start_time: "09:00:00", status: "tentative" }],
  decisions: [{ booking_id: "b1", decision: "rejected", reason: "Name does not match", decided_at: iso(30) }],
  eventCourse: { id: "c1", name: "Mini Course - Flyover", price: 2000, lessons: 2 },
});

const leaves = (o, prefix = "", out = []) => {
  if (o && typeof o === "object" && !Array.isArray(o)) {
    const keys = Object.keys(o);
    if (keys.length === 0) out.push(prefix);
    for (const k of keys) leaves(o[k], prefix ? `${prefix}.${k}` : k, out);
  } else out.push(prefix);
  return out;
};

test("coverage: every place in the JSON draft is listed with where it goes (or why it is not sent)", () => {
  const paths = new Set(COVERAGE.map((c) => c.path));
  const missing = leaves(FULL).filter((p) => !paths.has(p));
  assert.deepEqual(missing, [], `JSON places with no mapping entry: ${missing.join(", ")}`);
  const stale = [...paths].filter((p) => !leaves(FULL).includes(p));
  assert.deepEqual(stale, [], `mapping entries for places that no longer exist in the JSON: ${stale.join(", ")}`);
  assert.equal(new Set(COVERAGE.map((c) => c.path)).size, COVERAGE.length, "no place is listed twice");
  assert.ok(COVERAGE.every((c) => c.to.length > 0));
});

test("every field of the default rules reads a place that exists in the JSON (or a derived ctx value)", () => {
  const paths = new Set(leaves(FULL));
  for (const rule of DEFAULT_RULES) {
    for (const m of rule.value.matchAll(/\{([A-Za-z0-9_.]+)/g)) {
      const p = m[1];
      if (p.startsWith("ctx.")) continue;
      assert.ok(paths.has(p), `rule "${rule.key}" reads {${p}}, which is not in the JSON`);
    }
  }
  assert.equal(new Set(DEFAULT_RULES.map((r) => r.key)).size, DEFAULT_RULES.length, "a Cratio field is set by one rule");
});

test("the engine: places, filters, fallbacks; an empty result is left out", () => {
  const root = { a: { b: 1999.6, d: "2026-12-15", arr: ["x", "y"], yes: true, no: false, empty: "" } };
  assert.equal(renderTemplate("{a.b|round}", root), "2000");
  assert.equal(renderTemplate("Rs {a.b|round} on {a.d|date}", root), "Rs 2000 on Tue, 15 Dec 2026");
  assert.equal(renderTemplate("{a.arr|join}", root), "x, y");
  assert.equal(renderTemplate("{a.yes|yes}/{a.no|yes}", root), "Yes/No");
  assert.equal(renderTemplate("{a.empty|or:none given}", root), "none given");
  assert.equal(renderTemplate("{a.missing.deeper}", root), "");
  assert.equal(renderTemplate("{a.d|upper}", root), "2026-12-15");
  const draft = buildDraft({ lead: { id: "l", name: "N", email: "", phone10: "9000099101", lead_source: "funnel_entry", created_at: iso(0) }, events: [], bookings: [], shortages: [], callbacks: [] });
  const lead = buildLeadFromRules(draft, "abandoned", { stage: "s", nowIso: iso(1) });
  assert.equal(lead.courseFee, undefined, "no course, no fee: the field is not sent");
  assert.equal(lead.email, undefined, "an empty email is not sent");
});

test("changing the lead's look needs no code: overrides replace, add and remove fields; bad ones are ignored", () => {
  const base = DEFAULT_RULES.length;
  const rules = effectiveRules({ additionalNotes: "{ctx.followUp} | {ctx.note}", extraField: "{journey.location}", utm_source: null, "bad key!": "x", long: "x".repeat(501), nonString: 5 });
  assert.equal(rules.find((r) => r.key === "additionalNotes").value, "{ctx.followUp} | {ctx.note}");
  assert.equal(rules.find((r) => r.key === "extraField").value, "{journey.location}");
  assert.equal(rules.find((r) => r.key === "utm_source"), undefined, "null stops sending a field");
  assert.equal(rules.length, base, "one replaced, one added, one removed");
  assert.ok(!rules.some((r) => r.key === "bad key!" || r.key === "long" || r.key === "nonString"));
  const send = readSendSettings({ enabled: true, cases: ["dl"], phone_prefixes: ["9000099"], stage: "test-add", mapping: { extraField: "{journey.location}", utm_source: null, bad: 3 } });
  assert.deepEqual(send.mapping, { extraField: "{journey.location}", utm_source: null });
  const lead = buildWebhookLead(FULL, "booking_paid", send, iso(10));
  assert.equal(lead.extraField, "HSR Layout");
  assert.equal(lead.utm_source, undefined);
  assert.equal(lead.utm_medium, "cpc");
  assert.deepEqual(mappingTable(send.mapping).find((r) => r.key === "extraField"), { key: "extraField", rule: "{journey.location}" });
});

test("a fully populated customer: the lead carries it all, in the right fields", () => {
  const lead = buildLeadFromRules(FULL, "booking_paid", { stage: "S", nowIso: iso(10) });
  assert.equal(lead.leadStage, "S");
  assert.equal(lead.courseTenure, "2 Hours");
  assert.equal(lead.courseFee, lead.expectedRevenue, "every Cratio price field carries the same combined number");
  assert.equal(lead.courseFee, lead.priceOffered);
  assert.equal(lead.amountPaid, "2000");
  assert.equal(lead.paymentStatus, "Paid (first half)");
  assert.equal(lead.campaignContent, "ad1");
  assert.equal(lead.gclid, "G1");
  assert.match(lead.additionalNotes, /Ops: rejected \(Name does not match\)/);
  assert.match(lead.additionalNotes, /Free on Monday, Wednesday; 9 AM–12 PM, 6–9 PM/);
  assert.match(lead.additionalNotes, /Asked for a call back: not getting the preferred slot/);
  assert.match(lead.additionalNotes, /Preferred time to call: Evening/);
  assert.match(lead.additionalNotes, /No slot for the chosen days and times/);
  assert.ok(Object.values(lead).every((v) => v !== ""));
});

// ───────── the stage is decided later: per end reason, from the settings ─────────
function world(rows, settings) {
  const tables = { app_settings: [{ key: "cratio_lead_sync", value: settings }], funnel_lead_drafts: rows.map((r) => ({ attempts: 0, history: [], payload: null, payload_hash: null, cratio_form_id: null, last_error: null, updated_at: iso(0), ...r })) };
  const builder = (table) => {
    const st = { filters: [], op: "select", patch: null, lim: null, wantRows: false };
    const run = () => {
      let list = (tables[table] ?? []).filter((r) => st.filters.every((f) => f(r)));
      if (st.lim) list = list.slice(0, st.lim);
      if (st.op === "update") {
        for (const r of list) Object.assign(r, st.patch);
        return { data: st.wantRows ? list.map((r) => ({ phone10: r.phone10 })) : null, error: null };
      }
      return { data: list.map((r) => JSON.parse(JSON.stringify(r))), error: null };
    };
    const api = {
      select() { if (st.op === "update") st.wantRows = true; return api; },
      update(p) { st.op = "update"; st.patch = p; return api; },
      eq(c, v) { st.filters.push((r) => r[c] === v); return api; },
      in(c, v) { st.filters.push((r) => v.includes(r[c])); return api; },
      lt(c, v) { st.filters.push((r) => String(r[c]) < v); return api; },
      limit(n) { st.lim = n; return api; },
      maybeSingle: async () => ({ data: run().data?.[0] ?? null, error: null }),
      then: (res, rej) => Promise.resolve(run()).then(res, rej),
    };
    return api;
  };
  return { tables, client: { from: builder } };
}

test("stage per end reason: the settings decide (a reason without one falls back to the single stage)", async () => {
  const settings = { mode: "shadow", wait_minutes: 60, enabled_from: iso(-5000), stages: { booking_paid: "Stage Paid", abandoned: "Stage Left" }, send: { enabled: true, cases: ["dl", "ll"], phone_prefixes: ["9000099"], stage: "test-add" } };
  const paid = { phone10: "9000099101", draft: FULL, state: "ready", end_reason: "booking_paid" };
  const left = { phone10: "9000099102", draft: { ...FULL, phone10: "9000099102" }, state: "ready", end_reason: "abandoned" };
  const expert = { phone10: "9000099103", draft: { ...FULL, phone10: "9000099103" }, state: "ready", end_reason: "expert_requested" };
  const w = world([paid, left, expert], settings);
  const posted = [];
  const fetchFn = async (url, init) => {
    posted.push(JSON.parse(init.body));
    return { status: 200, text: async () => "Payload Received" };
  };
  const s = await sendReadyDrafts({ client: w.client, env: (n) => (n === "CRATIO_WEBHOOK_URL" ? "https://crm.example/h" : undefined), fetchFn, now: () => new Date(T0.getTime() + 3_600_000) });
  assert.equal(s.sent, 3);
  const stageOf = (phone) => posted.find((p) => p.phone === `+91${phone}`).leadStage;
  assert.deepEqual([stageOf("9000099101"), stageOf("9000099102"), stageOf("9000099103")], ["Stage Paid", "Stage Left", "test-add"]);
  assert.equal(readSyncSettings(settings).stages.booking_paid, "Stage Paid");
});
