import { fileURLToPath } from "node:url";
// The "no 4W licence" branches of the funnel, server side: the 2W answer, the Sales-callback request, and the Cratio
// anchors (labelled placeholders: no integration, no network, no leads).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { normalizeTwoWheelerAnswer } from "../_shared/twoWheelerAnswer.ts";
import { CALLBACK_REASONS, answersFor, handleCallbackRequest } from "../_shared/salesCallback.ts";
import {
  cratioDlHolderSalesFollowUp,
  cratioRtoAndClassDpPaidLeads,
  cratioRtoAndClassFullPaymentLead,
  cratioRtoOnlyFullPaymentLead,
  cratioSalesCallbackLead,
  runAnchor,
} from "../_shared/cratioAnchors.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const SESSION = "11111111-1111-4111-8111-111111111111";
const LEAD = "22222222-2222-4222-8222-222222222222";

// ───────── the 2W answer ─────────
test("2W answer: not asked is fine; has / sameState are booleans; 'same state' only means something with a 2W licence", () => {
  for (const notAsked of [undefined, null]) assert.deepEqual(normalizeTwoWheelerAnswer(notAsked), { ok: true, value: null });
  assert.deepEqual(normalizeTwoWheelerAnswer({ has: true, sameState: true }).value, { has: true, sameState: true });
  assert.deepEqual(normalizeTwoWheelerAnswer({ has: true, sameState: false }).value, { has: true, sameState: false });
  assert.deepEqual(normalizeTwoWheelerAnswer({ has: true }).value, { has: true, sameState: null }, "a 4W DL holder is not asked 'same state'");
  assert.deepEqual(normalizeTwoWheelerAnswer({ has: false, sameState: true }).value, { has: false, sameState: null }, "no 2W licence: 'same state' is dropped, never trusted");
});

test("2W answer: anything else is refused", () => {
  for (const bad of ["yes", 1, [], { has: "yes" }, { has: 1 }, {}, { has: true, sameState: "no" }, { has: true, sameState: 0 }]) {
    assert.equal(normalizeTwoWheelerAnswer(bad).ok, false, JSON.stringify(bad));
  }
});

// ───────── the Sales callback ─────────
test("callback: the ONE reason needs exactly the answers that lead to it", () => {
  assert.deepEqual([...CALLBACK_REASONS], ["2w_other_state", "no_4w_no_2w", "own_ll", "no_preferred_slot"]);
  // "I'll get my own LL": needs the no-4W answer AND the own-LL statement, nothing else
  assert.deepEqual(answersFor("own_ll", { licence4W: "none", ownLl: true, junk: 1 }), { ok: true, value: { licence4W: "none", ownLl: true } });
  for (const a of [{ licence4W: "none" }, { licence4W: "none", ownLl: false }, { licence4W: "dl", ownLl: true }, null]) assert.equal(answersFor("own_ll", a).ok, false, JSON.stringify(a));
  assert.deepEqual(answersFor("2w_other_state", { licence4W: "none", has2W: true, sameState: false, junk: 1 }), { ok: true, value: { licence4W: "none", has2W: true, sameState: false } });
  // a visitor cannot ask for a callback they were not owed
  for (const a of [
    { licence4W: "none", has2W: true, sameState: true },
    { licence4W: "none", has2W: false },
    { licence4W: "none", has2W: false, sameState: false },
    { licence4W: "ll", has2W: true, sameState: false },
    { licence4W: "dl", has2W: true, sameState: false },
    null,
  ]) assert.equal(answersFor("2w_other_state", a).ok, false, JSON.stringify(a));
});

const world = (withLead = true) => {
  const db = createFakeFunnelDb({
    funnel_leads: withLead ? [{ id: LEAD, phone_normalized: "9000000001" }] : [],
    lead_sessions: withLead ? [{ id: "s1", client_session_id: SESSION, lead_id: LEAD }] : [{ id: "s1", client_session_id: SESSION, lead_id: null }],
  });
  return { db, call: (body) => handleCallbackRequest(body, { client: db.client }) };
};
const rejects = async (p, code) => {
  try { await p; } catch (e) { assert.equal(e.code, code, e.message); return; }
  assert.fail(`expected ${code}`);
};
const ASK = { client_session_id: SESSION, reason: "2w_other_state", answers: { licence4W: "none", has2W: true, sameState: false } };

test("a completed DP blocks a later Sales callback for the same phone", async () => {
  const w = world();
  w.db.tables.funnel_instructor_shortages.push({ id: "dp", phone_normalized: "9000000001", payment_status: "paid" });
  await rejects(w.call(ASK), "purchase_complete");
  assert.equal(w.db.tables.funnel_callback_requests.length, 0);
});

test("callback: stored once per phone, including old clients without an origin", async () => {
  const w = world();
  const first = await w.call(ASK);
  assert.deepEqual([first.ok, first.requested, first.alreadyRequested], [true, true, false]);
  const again = await w.call(ASK);
  assert.equal(again.alreadyRequested, true);
  assert.equal(w.db.tables.funnel_callback_requests.length, 1);
  const row = w.db.tables.funnel_callback_requests[0];
  assert.deepEqual([row.reason, row.lead_id, row.client_session_id], ["2w_other_state", LEAD, SESSION]);
  assert.deepEqual(row.answers, { ...ASK.answers, booking_locked: true, origin: "licence" });
  const newSession = "33333333-3333-4333-8333-333333333333";
  w.db.tables.lead_sessions.push({ id: "s2", client_session_id: newSession, lead_id: LEAD });
  const repeat = await w.call({ client_session_id: newSession, reason: "no_preferred_slot", origin: "expert" });
  assert.equal(repeat.alreadyRequested, true);
  assert.equal(w.db.tables.funnel_callback_requests.length, 1);
});

test("the shared out-of-state callback preserves licence answers and locks the phone once", async () => {
  const w = world();
  const body = { ...ASK, origin: "licence" };
  assert.equal((await w.call(body)).alreadyRequested, false);
  assert.deepEqual(w.db.tables.funnel_callback_requests[0].answers, {
    ...ASK.answers, origin: "licence", booking_locked: true,
  });
  assert.equal((await w.call({ client_session_id: SESSION, reason: "no_preferred_slot", origin: "expert" })).alreadyRequested, true);
  assert.equal(w.db.tables.funnel_callback_requests.length, 1);
});

test("callback: sign-up first, a real session, a known reason, honest answers; nothing is written otherwise", async () => {
  const noLead = world(false);
  await rejects(noLead.call(ASK), "lead_required");
  assert.equal(noLead.db.tables.funnel_callback_requests.length, 0);
  const w = world();
  await rejects(w.call({ ...ASK, client_session_id: "nope" }), "validation_error");
  await rejects(w.call({ ...ASK, reason: "something_else" }), "validation_error");
  await rejects(w.call({ ...ASK, answers: { licence4W: "none", has2W: false } }), "validation_error");
  await rejects(w.call({ ...ASK, answers: { licence4W: "dl", has2W: true, sameState: false } }), "validation_error");
  assert.equal(w.db.tables.funnel_callback_requests.length, 0);
});

// ───────── the Cratio anchors ─────────
test("anchors: every one is a placeholder that says so and returns nothing else", async () => {
  const all = [
    [cratioSalesCallbackLead, "SALES_CALLBACK"],
    [cratioRtoAndClassFullPaymentLead, "RTO_AND_CLASS_FULL_PAYMENT"],
    [cratioRtoAndClassDpPaidLeads, "RTO_AND_CLASS_DP_PAID"],
    [cratioRtoOnlyFullPaymentLead, "RTO_ONLY_FULL_PAYMENT"],
    [cratioDlHolderSalesFollowUp, "DL_HOLDER_SALES_FOLLOW_UP"],
  ];
  for (const [fn, id] of all) assert.deepEqual(await fn({ anything: true }), { anchor: id, status: "not_implemented" });
});

test("anchors: no Cratio integration exists in the anchor file (no network, no env, no payload, no ids)", () => {
  const src = readFileSync(new URL("../_shared/cratioAnchors.ts", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .join("\n");
  for (const forbidden of ["fetch(", "Deno.env", "CRATIO_", "XMLHttpRequest", "webhook", "https://", "apirequest"]) {
    assert.ok(!src.includes(forbidden), `the anchor file must not contain ${forbidden}`);
  }
});

test("anchors: a failing anchor can never affect the caller", async () => {
  assert.equal(await runAnchor(async () => { throw new Error("boom"); }), null);
  assert.deepEqual(await runAnchor(() => cratioSalesCallbackLead({})), { anchor: "SALES_CALLBACK", status: "not_implemented" });
});

test("anchors: every call site is tagged CRATIO-ANCHOR with a known id, so they are easy to find and replace", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { if (n === "_tests") continue; const p = join(d, n); statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") && files.push(p); } };
  walk(root);
  const tagged = new Map();
  for (const f of files) {
    if (f.endsWith("cratioAnchors.ts")) continue;
    for (const m of readFileSync(f, "utf8").matchAll(/CRATIO-ANCHOR ([A-Z_]+)/g)) tagged.set(m[1], (tagged.get(m[1]) ?? 0) + 1);
  }
  for (const id of ["SALES_CALLBACK", "RTO_AND_CLASS_FULL_PAYMENT", "RTO_AND_CLASS_DP_PAID", "RTO_ONLY_FULL_PAYMENT", "DL_HOLDER_SALES_FOLLOW_UP"]) {
    assert.ok(tagged.get(id) >= 1, `no call site is tagged CRATIO-ANCHOR ${id}`);
  }
});
