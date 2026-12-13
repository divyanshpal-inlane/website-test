import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoCallbackLock, assertLearnerHasNoCallbackLock, hasCallbackLock } from "../_shared/callbackLock.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const phone = "9000000999";
const clientFor = (reason, answers) => createFakeFunnelDb({
  funnel_leads: [{ id: "lead", phone_normalized: phone }],
  Learner: [{ id: "learner", phone: `+91${phone}` }],
  funnel_callback_requests: [{ id: "request", lead_id: "lead", reason, answers }],
}).client;

test("confirmed terminal callbacks block booking for the same phone or learner, not other customers", async () => {
  const client = clientFor("no_preferred_slot", { booking_locked: true, origin: "expert" });
  assert.equal(await hasCallbackLock(client, "lead"), true);
  await assert.rejects(assertNoCallbackLock(client, `+91 ${phone}`), { code: "callback_already_requested" });
  await assert.rejects(assertLearnerHasNoCallbackLock(client, "learner"), { code: "callback_already_requested" });
  await assert.doesNotReject(assertNoCallbackLock(client, "9000000888"));
});

test("existing callback journeys without the explicit terminal marker are not changed", async () => {
  for (const client of [clientFor("no_preferred_slot", {}), clientFor("2w_other_state", { booking_locked: true })]) {
    assert.equal(await hasCallbackLock(client, "lead"), false);
    await assert.doesNotReject(assertNoCallbackLock(client, phone));
  }
});
