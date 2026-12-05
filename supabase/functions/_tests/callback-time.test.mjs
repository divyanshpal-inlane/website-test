// The Sales-callback ending: after the request is noted the visitor picks when they would like the call; then a thank-you page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { CALLBACK_TIMES, callbackTimeLabel, isCallbackTime } from "../_shared/callbackTimes.ts";
import { handleCallbackRequest, handleCallbackTime } from "../_shared/salesCallback.ts";
import { buildDraft, buildNote } from "../_shared/leadDraft.ts";
import { CALLBACK_TIMES as CLIENT_TIMES, callbackTimeLabel as clientLabel } from "../../../src/utils/callbackTimes.js";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const SESSION = "11111111-1111-4111-8111-111111111111";
const LEAD = "99999999-9999-4999-8999-999999999999";
const ASK = { client_session_id: SESSION, reason: "2w_other_state", answers: { licence4W: "none", has2W: true, sameState: false } };
const rejects = async (p, code) => {
  try { await p; } catch (e) { assert.equal(e.code, code, e.message); return; }
  assert.fail(`expected ${code}`);
};
const world = () => {
  const db = createFakeFunnelDb({
    funnel_leads: [{ id: LEAD, phone_normalized: "9000000001" }],
    lead_sessions: [{ id: "s1", client_session_id: SESSION, lead_id: LEAD }],
  });
  return { db, ask: () => handleCallbackRequest(ASK, { client: db.client }), setTime: (body) => handleCallbackTime(body, { client: db.client }) };
};

test("the windows on offer are the same on the website and the server", () => {
  assert.deepEqual(CLIENT_TIMES, CALLBACK_TIMES.map((t) => ({ ...t })));
  assert.deepEqual(CALLBACK_TIMES.map((t) => t.key), ["morning", "afternoon", "evening", "anytime"]);
  assert.equal(clientLabel("evening"), callbackTimeLabel("evening"));
  assert.ok(isCallbackTime("anytime") && !isCallbackTime("midnight") && !isCallbackTime(undefined));
});

test("the preferred time is saved on the request, and can be changed", async () => {
  const w = world();
  await w.ask();
  const r = await w.setTime({ client_session_id: SESSION, reason: "2w_other_state", preferredTime: "evening" });
  assert.deepEqual([r.ok, r.preferredTime], [true, "evening"]);
  const row = w.db.tables.funnel_callback_requests[0];
  assert.equal(row.preferred_time, "evening");
  assert.ok(row.preferred_time_at);
  await w.setTime({ client_session_id: SESSION, reason: "2w_other_state", preferredTime: "morning" });
  assert.equal(w.db.tables.funnel_callback_requests[0].preferred_time, "morning");
  assert.equal(w.db.tables.funnel_callback_requests.length, 1, "still one request");
});

test("the preferred time is refused without a real request, a real session, or a window from the list", async () => {
  const w = world();
  const body = { client_session_id: SESSION, reason: "2w_other_state", preferredTime: "morning" };
  await rejects(w.setTime(body), "callback_not_found"); // nothing asked yet: the browser cannot invent a request
  await w.ask();
  await rejects(w.setTime({ ...body, preferredTime: "midnight" }), "validation_error");
  await rejects(w.setTime({ ...body, preferredTime: undefined }), "validation_error");
  await rejects(w.setTime({ ...body, client_session_id: "nope" }), "validation_error");
  await rejects(w.setTime({ ...body, reason: "something_else" }), "validation_error");
  await rejects(w.setTime({ ...body, client_session_id: "22222222-2222-4222-8222-222222222222" }), "callback_not_found");
  assert.equal(w.db.tables.funnel_callback_requests[0].preferred_time ?? null, null, "nothing was written");
});

test("the Cratio lead draft carries the preferred time into the note for Sales", () => {
  const src = {
    lead: { id: LEAD, name: "Asha", email: "", phone10: "9000000001", lead_source: "funnel_entry", created_at: "2026-12-04T10:00:00Z", last_activity_at: "2026-12-04T10:05:00Z" },
    events: [], bookings: [], shortages: [],
    callbacks: [{ reason: "2w_other_state", preferred_time: "afternoon" }],
  };
  const d = buildDraft(src);
  assert.equal(d.callback.preferredTime, "afternoon");
  assert.match(buildNote(d, "callback_requested"), /Preferred time to call: Afternoon \(12 PM - 4 PM\)\./);
  assert.doesNotMatch(buildNote(buildDraft({ ...src, callbacks: [{ reason: "2w_other_state" }] }), "callback_requested"), /Preferred time/);
});

test("the website: Continue stays available once the request is noted, asks for the time, and leads to the thank-you page", () => {
  const flow = read("src/pages/booking/BookingFlowPage.jsx");
  assert.match(flow, /disabled=\{onCallback \? !form\.callbackNoted \|\| savingCallback : !ready\}/);
  assert.match(flow, /setForm\(\{ callbackNeedsTime: true \}\)/, "no time chosen: it asks instead of failing silently");
  assert.match(flow, /navigate\("\/book\/callback-thanks"/);
  const card = read("src/components/booking/SalesCallbackCard.jsx");
  assert.match(card, /When should we call you\?/);
  assert.match(card, /role="radiogroup"/);
  assert.match(card, /setForm\(\{ callbackNoted: true \}\)/);
  assert.match(read("src/App.jsx"), /path: "\/book\/callback-thanks"/);
  assert.match(read("src/utils/funnelPageTracker.js"), /callback-thanks/);
  assert.match(read("src/components/booking/TalkToExpertButton.jsx"), /\/book\/callback-thanks/);
  assert.match(read("src/components/booking/ServiceQualification.jsx"), /callbackNoted: false, callbackTime: null, callbackNeedsTime: false/, "changing an answer starts the callback over");
});
