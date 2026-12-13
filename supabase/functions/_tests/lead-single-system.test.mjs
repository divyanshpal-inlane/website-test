// ONE lead system for the first two cases: who owns a customer's Cratio lead, and that the other lead paths stand down for them
// (and only for them) so exactly one lead is made.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { readSendSettings } from "../_shared/leadDraft.ts";
import { draftOwnsLead, draftOwnsLeadFor, inSendScope } from "../_shared/leadOwnership.ts";
import { draftOwnsBooking, enqueueAfterBookingPaid } from "../_shared/licenceActions.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const SEND = { enabled: true, cases: ["dl", "ll"], phone_prefixes: ["9000099"], stage: "test-add" };
const send = (o = {}) => readSendSettings({ ...SEND, ...o });
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("scope: on, the licence is a listed case, and the phone is listed (test phase) or all_phones is on (go-live)", () => {
  assert.equal(inSendScope(send(), "dl", "9000099101"), true);
  assert.equal(inSendScope(send(), "ll", "9000099201"), true);
  assert.equal(inSendScope(send(), "none", "9000099101"), false, "no 4W licence is not one of the first two cases");
  assert.equal(inSendScope(send(), null, "9000099101"), false);
  assert.equal(inSendScope(send(), "dl", "9812345678"), false, "a real customer is out of scope in the test phase");
  assert.equal(inSendScope(send({ phone_prefixes: [] }), "dl", "9000099101"), false, "an empty list is nobody");
  assert.equal(inSendScope(send({ enabled: false }), "dl", "9000099101"), false);
  assert.equal(inSendScope(send({ cases: ["ll"] }), "dl", "9000099101"), false);
  assert.equal(inSendScope(send({ phone_prefixes: [], all_phones: true }), "dl", "9812345678"), true, "go-live: everybody in the cases");
  assert.equal(inSendScope(send({ phone_prefixes: [], all_phones: "yes" }), "dl", "9812345678"), false, "only a real true turns it on");
  assert.equal(inSendScope(send({ all_phones: true }), "none", "9812345678"), false, "go-live still means DL and LL holders only");
});

test("ownership: a dry run posts nothing, so the older lead paths keep working", () => {
  assert.equal(draftOwnsLead(send(), "dl", "9000099101"), true);
  assert.equal(draftOwnsLead(send({ dry_run: true }), "dl", "9000099101"), false);
  assert.equal(draftOwnsLead(send(), "dl", "9812345678"), false);
});

const world = (settings, extra = {}) =>
  createFakeFunnelDb({
    app_settings: settings ? [{ key: "cratio_lead_sync", value: { mode: "shadow", enabled_from: "2026-12-01T00:00:00Z", send: settings } }] : [],
    Learner: [{ id: "L1", phone: "9000099101" }, { id: "L2", phone: "9812345678" }, { id: "L3", phone: "9000099201" }],
    booking: [
      { id: "b-dl-test", learner_id: "L1", licence_type: "DL", status: "confirmed" },
      { id: "b-dl-real", learner_id: "L2", licence_type: "DL", status: "confirmed" },
      { id: "b-ll-test", learner_id: "L3", licence_type: "LL", status: "confirmed" },
      { id: "b-own", learner_id: "L1", licence_type: null, status: "confirmed", qualification: { ownLicence: true } },
    ],
    funnel_outbox: [],
    ...extra,
  });
const kinds = (db, id) => db.tables.funnel_outbox.filter((r) => r.booking_id === id).map((r) => r.kind).sort();

test("paid DL / LL booking in scope: ONE lead (the draft's); the sales-call task still happens", async () => {
  const db = world(SEND);
  await enqueueAfterBookingPaid(db.client ?? db, "b-dl-test");
  await enqueueAfterBookingPaid(db.client ?? db, "b-ll-test");
  assert.deepEqual(kinds(db, "b-dl-test"), ["sales_task"], "no separate Closed Won lead for a DL holder in scope");
  assert.deepEqual(kinds(db, "b-ll-test"), ["sales_task"], "nor for an LL holder");
  assert.equal(await draftOwnsBooking(db.client ?? db, "b-dl-test"), true);
});

test("a real customer, a dry run, a missing setting and an own-LL booking keep the existing lead exactly as before", async () => {
  const db = world(SEND);
  await enqueueAfterBookingPaid(db.client ?? db, "b-dl-real");
  assert.deepEqual(kinds(db, "b-dl-real"), ["cratio_lead", "sales_task"], "test phase: real customers are untouched");
  await enqueueAfterBookingPaid(db.client ?? db, "b-own");
  assert.deepEqual(kinds(db, "b-own"), ["cratio_lead", "sales_task"], "own-LL is not one of the first two cases");
  const dry = world({ ...SEND, dry_run: true });
  await enqueueAfterBookingPaid(dry.client ?? dry, "b-dl-test");
  assert.deepEqual(kinds(dry, "b-dl-test"), ["cratio_lead", "sales_task"], "while it is a dry run nothing is posted, so the old lead stays");
  const none = world(null);
  await enqueueAfterBookingPaid(none.client ?? none, "b-dl-test");
  assert.deepEqual(kinds(none, "b-dl-test"), ["cratio_lead", "sales_task"], "no setting at all: exactly today's behaviour");
});

test("go-live (all_phones): every DL / LL holder is the draft's, the older lead stands down for all of them", async () => {
  const db = world({ enabled: true, cases: ["dl", "ll"], phone_prefixes: [], all_phones: true, stage: "x" });
  await enqueueAfterBookingPaid(db.client ?? db, "b-dl-real");
  assert.deepEqual(kinds(db, "b-dl-real"), ["sales_task"]);
});

test("a settings read that fails never takes a lead away", async () => {
  const broken = { from: () => { throw new Error("db down"); } };
  assert.equal(await draftOwnsLeadFor(broken, "dl", "9000099101"), false);
});

test("the down-payment leads stand down the same way, and the sender is the only new poster", () => {
  const dp = read("_shared/dpHandler.ts");
  assert.match(dp, /draftOwnsLeadFor\(client, dpLicence, s\.phone_normalized\)/);
  assert.match(dp, /cratio_status: "disabled"/);
  assert.match(read("_shared/priorityHoldHandler.ts"), /draftOwnsLeadFor\(deps\.client, "dl", hold\.phone_normalized\)/);
  assert.match(read("_shared/licenceActions.ts"), /the draft sender owns this lead/);
  // the sales-call task path is not gated
  assert.match(read("_shared/licenceActions.ts"), /kind: "sales_task", dedupeKey: keys\[1\], bookingId/);
});
