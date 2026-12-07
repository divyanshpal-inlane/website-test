// The funnel WhatsApp switch (app_settings.messaging_flags). It must stop ONLY the funnel's own WhatsApp messages, and only on an
// explicit false: everything else keeps working whatever the switch says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isFunnelWhatsAppAllowed, loadMessagingFlags, readMessagingFlags, sendFunnelWhatsApp } from "../_shared/messagingFlags.ts";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("default is ON; only an explicit false turns the funnel WhatsApp off", () => {
  assert.equal(readMessagingFlags(null).funnelWhatsApp, true);
  assert.equal(readMessagingFlags({}).funnelWhatsApp, true);
  assert.equal(readMessagingFlags({ funnel_whatsapp: true }).funnelWhatsApp, true);
  assert.equal(readMessagingFlags({ funnel_whatsapp: false }).funnelWhatsApp, false);
  for (const junk of ["false", 0, null, "off", "no"]) assert.equal(readMessagingFlags({ funnel_whatsapp: junk }).funnelWhatsApp, true, `only the boolean false: ${junk}`);
});

test("single message types can be stopped while the switch stays on", () => {
  const flags = readMessagingFlags({ funnel_whatsapp: true, funnel_whatsapp_disabled_types: ["SCHEDULE_PREPARED", "", 7, " THANK_YOU "] });
  assert.deepEqual(flags.funnelWhatsAppDisabledTypes, ["SCHEDULE_PREPARED", "THANK_YOU"]);
  assert.equal(isFunnelWhatsAppAllowed(flags, "SCHEDULE_PREPARED"), false);
  assert.equal(isFunnelWhatsAppAllowed(flags, "PAYMENT_LINK"), true);
  assert.equal(isFunnelWhatsAppAllowed(readMessagingFlags({ funnel_whatsapp: false }), "PAYMENT_LINK"), false);
});

const db = (result, invoke) => ({
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }),
  functions: { invoke },
});

test("loading fails OPEN: a missing row or an unreadable table never stops a message", async () => {
  assert.equal((await loadMessagingFlags(db({ data: null, error: null }))).funnelWhatsApp, true);
  assert.equal((await loadMessagingFlags(db({ data: null, error: { message: "down" } }))).funnelWhatsApp, true);
  assert.equal((await loadMessagingFlags({ from: () => { throw new Error("boom"); } })).funnelWhatsApp, true);
  assert.equal((await loadMessagingFlags(db({ data: { value: { funnel_whatsapp: false } }, error: null }))).funnelWhatsApp, false);
});

test("ON: send-message gets exactly the request the callers always sent", async () => {
  const calls = [];
  const client = db({ data: { value: { funnel_whatsapp: true } }, error: null }, async (name, opts) => { calls.push([name, opts]); return { error: null }; });
  const r = await sendFunnelWhatsApp(client, { messageType: "SCHEDULE_PREPARED", body: { learner_id: "L1", start_date: "21/12/2026", start_time: "07:00:00" } });
  assert.deepEqual(r, { sent: true });
  assert.deepEqual(calls, [["send-message", { body: { message_type: "SCHEDULE_PREPARED", learner_id: "L1", start_date: "21/12/2026", start_time: "07:00:00" } }]]);
});

test("OFF (or a disabled type): nothing is sent and nothing throws", async () => {
  for (const value of [{ funnel_whatsapp: false }, { funnel_whatsapp: true, funnel_whatsapp_disabled_types: ["SCHEDULE_PREPARED"] }]) {
    const calls = [];
    const client = db({ data: { value }, error: null }, async () => { calls.push(1); return { error: null }; });
    const r = await sendFunnelWhatsApp(client, { messageType: "SCHEDULE_PREPARED", body: { learner_id: "L1" } });
    assert.deepEqual(r, { sent: false, reason: "switched_off" });
    assert.equal(calls.length, 0);
  }
});

test("a send error still reaches the caller (they stay fail-soft)", async () => {
  const client = db({ data: null, error: null }, async () => ({ error: new Error("heltar down") }));
  await assert.rejects(() => sendFunnelWhatsApp(client, { messageType: "X", body: { learner_id: "L" } }), /heltar down/);
});

test("the funnel's two WhatsApp messages go through the switch; nothing else in the funnel sends one directly", () => {
  const review = read("supabase/functions/review-booking/index.ts");
  const pay = read("supabase/functions/approve-booking-payment/index.ts");
  assert.match(review, /sendFunnelWhatsApp\(client, \{\s*messageType: "SCHEDULE_PREPARED"/);
  assert.match(pay, /sendFunnelWhatsApp\(client, \{\s*messageType: THANK_YOU_MESSAGE_TYPE/);
  for (const f of [review, pay]) assert.doesNotMatch(f, /functions\.invoke\("send-message"/, "no direct call to send-message is left");
});

test("the switch does not reach the hosted send-message function or the webapp", () => {
  const files = ["supabase/functions/_shared/messagingFlags.ts"];
  for (const f of files) assert.doesNotMatch(read(f), /Deno\.serve|serve\(/, "a helper, not a function that could be deployed over send-message");
  const cfg = read("supabase/config.toml");
  assert.doesNotMatch(cfg, /\[functions\.send-message\]/, "send-message is hosted: never configured or deployed from here");
});
