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

test("confirmed terminal callbacks block booking for the same phone or learner, not other customers", async () => {
  for (const [reason, origin] of [["no_preferred_slot", "expert"], ["2w_other_state", "licence"]]) {
    const client = clientFor(reason, { booking_locked: true, origin });
    assert.equal(await hasCallbackLock(client, "lead"), true);
    await assert.rejects(assertNoCallbackLock(client, `+91 ${phone}`), { code: "callback_already_requested" });
    await assert.rejects(assertLearnerHasNoCallbackLock(client, "learner"), { code: "callback_already_requested" });
    await assert.doesNotReject(assertNoCallbackLock(client, "9000000888"));
  }
});

test("prior confirmed requests lock the phone even when an old client omitted booking_locked", async () => {
  for (const reason of ["no_preferred_slot", "2w_other_state", "no_4w_no_2w"]) {
    for (const callbackPhone of ["6123456789", "7123456789", "8123456789", "9123456789"]) {
      const client = clientFor(reason, {}, callbackPhone);
      assert.equal(await hasCallbackLock(client, "lead"), true);
      await assert.rejects(assertNoCallbackLock(client, `+91 ${callbackPhone.slice(0, 5)} ${callbackPhone.slice(5)}`), { code: "callback_already_requested" });
      await assert.doesNotReject(assertNoCallbackLock(client, "9988776655"));
    }
  }
  await assert.doesNotReject(assertNoCallbackLock(clientFor("unrelated", {}), phone));
});
