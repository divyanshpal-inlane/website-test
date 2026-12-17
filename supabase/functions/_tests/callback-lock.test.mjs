import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoCallbackLock, assertLearnerHasNoCallbackLock, hasCallbackLock } from "../_shared/callbackLock.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const phone = "9000000999";
const clientFor = (reason, answers, callbackPhone = phone) => createFakeFunnelDb({
  funnel_leads: [{ id: "lead", phone_normalized: callbackPhone }],
  Learner: [{ id: "learner", phone: `+91${callbackPhone}` }],
  funnel_callback_requests: [{ id: "request", lead_id: "lead", reason, answers }],
}).client;

test("licence callbacks block booking for the same phone or learner, not other customers", async () => {
  for (const [reason, origin] of [["2w_other_state", "licence"], ["no_4w_no_2w", "licence"]]) {
    const client = clientFor(reason, { booking_locked: true, origin });
    assert.equal(await hasCallbackLock(client, "lead"), true);
    await assert.rejects(assertNoCallbackLock(client, `+91 ${phone}`), { code: "callback_already_requested" });
    await assert.rejects(assertLearnerHasNoCallbackLock(client, "learner"), { code: "callback_already_requested" });
    await assert.doesNotReject(assertNoCallbackLock(client, "9000000888"));
  }
});

test("prior confirmed requests lock the phone even when an old client omitted booking_locked", async () => {
  for (const reason of ["2w_other_state", "no_4w_no_2w"]) {
    for (const callbackPhone of ["6123456789", "7123456789", "8123456789", "9123456789"]) {
      const client = clientFor(reason, {}, callbackPhone);
      assert.equal(await hasCallbackLock(client, "lead"), true);
      await assert.rejects(assertNoCallbackLock(client, `+91 ${callbackPhone.slice(0, 5)} ${callbackPhone.slice(5)}`), { code: "callback_already_requested" });
      await assert.doesNotReject(assertNoCallbackLock(client, "9988776655"));
    }
  }
  await assert.doesNotReject(assertNoCallbackLock(clientFor("unrelated", {}), phone));
});

test("talk to an expert and 'Times don't work?' lock booking and payment like every other callback", async () => {
  const client = clientFor("no_preferred_slot", { origin: "expert" });
  assert.equal(await hasCallbackLock(client, "lead"), true);
  await assert.rejects(assertNoCallbackLock(client, `+91 ${phone}`), { code: "callback_already_requested" });
});

import { handleCallbackRequest } from "../_shared/salesCallback.ts";

const LEAD = "11111111-1111-4111-8111-111111111111";

test("requesting an expert or slot callback is stored once and locks the phone", async () => {
  const session = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  for (const origin of ["expert", "schedule"]) {
    const db = createFakeFunnelDb({
      funnel_leads: [{ id: LEAD, phone_normalized: phone }],
      lead_sessions: [{ id: "s", client_session_id: session, lead_id: LEAD }],
      Learner: [], booking: [], funnel_callback_requests: [],
    });
    const first = await handleCallbackRequest({ client_session_id: session, reason: "no_preferred_slot", origin }, { client: db.client });
    assert.deepEqual([first.requested, first.alreadyRequested], [true, false], origin);
    assert.equal(db.tables.funnel_callback_requests[0].answers.booking_locked, true);
    assert.equal(await hasCallbackLock(db.client, LEAD), true);
    await assert.rejects(assertNoCallbackLock(db.client, phone), { code: "callback_already_requested" });
    assert.equal((await handleCallbackRequest({ client_session_id: session, reason: "no_preferred_slot", origin }, { client: db.client })).alreadyRequested, true);
    assert.equal(db.tables.funnel_callback_requests.length, 1);
  }
});

test("a licence callback still locks the lead and answers with alreadyRequested", async () => {
  const session = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const db = createFakeFunnelDb({
    funnel_leads: [{ id: LEAD, phone_normalized: phone }],
    lead_sessions: [{ id: "s", client_session_id: session, lead_id: LEAD }],
    Learner: [], booking: [], funnel_callback_requests: [],
  });
  const answers = { licence4W: "none", has2W: true, sameState: false };
  await handleCallbackRequest({ client_session_id: session, reason: "2w_other_state", answers }, { client: db.client });
  assert.equal(db.tables.funnel_callback_requests[0].answers.booking_locked, true);
  assert.equal(await hasCallbackLock(db.client, LEAD), true);
  await assert.rejects(assertNoCallbackLock(db.client, phone), { code: "callback_already_requested" });
});

test("I'll get my own LL is a locking licence callback: stored once, answers kept, booking and payment closed", async () => {
  const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const db = createFakeFunnelDb({
    funnel_leads: [{ id: LEAD, phone_normalized: phone }],
    lead_sessions: [{ id: "s", client_session_id: session, lead_id: LEAD }],
    Learner: [], booking: [], funnel_callback_requests: [],
  });
  const body = { client_session_id: session, reason: "own_ll", answers: { licence4W: "none", ownLl: true, junk: 1 }, origin: "licence" };
  const first = await handleCallbackRequest(body, { client: db.client });
  assert.deepEqual([first.requested, first.alreadyRequested], [true, false]);
  assert.deepEqual(db.tables.funnel_callback_requests[0].answers, { licence4W: "none", ownLl: true, booking_locked: true, origin: "licence" });
  assert.equal((await handleCallbackRequest(body, { client: db.client })).alreadyRequested, true);
  assert.equal(db.tables.funnel_callback_requests.length, 1);
  await assert.rejects(assertNoCallbackLock(db.client, phone), { code: "callback_already_requested" });
  await assert.rejects(handleCallbackRequest({ ...body, answers: { licence4W: "none" }, client_session_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, { client: db.client }), { code: "validation_error" });
});
