// TEMPORARY Cratio test delivery (see priceGate.ts). Covers every condition that
// must hold before a real CRM lead is created, and the at-most-once guarantee.
// The CRM is never contacted: `send` is an injected spy.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createFakeFunnelDb, installNoNetworkGuard } from "./support/fakeFunnelDb.mjs";
import {
  capturePriceLead,
  readCratioTestSettings,
  decideCratioDelivery,
} from "../_shared/priceGate.ts";
import { resetRateLimits } from "../_shared/funnelStore.ts";

const SECRET = "test-secret-do-not-use-in-prod";
const CONFIG = { enabled: true, requireClientFlag: false };
const URL_ = "https://crm.example.invalid/webhook";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const TEST_PHONE = "9000000991";

let net;
beforeEach(() => {
  resetRateLimits();
  net = installNoNetworkGuard();
});
afterEach(() => net.restore());

const ALLOWED = readCratioTestSettings({ cratio_test_toggle_allowed: true });

function spy({ ok = true, throws = false } = {}) {
  const calls = [];
  const send = async (url, payload) => {
    calls.push({ url, payload });
    if (throws) throw new Error("network down");
    return { ok };
  };
  return { calls, send };
}

function input(cratio, overrides = {}) {
  return {
    config: CONFIG,
    secret: SECRET,
    clientSessionId: S1,
    name: "Test Person",
    email: "test.person@example.invalid",
    phone: TEST_PHONE,
    courseId: "f60e5fdb-787a-4b40-844d-4e66416a6c8f",
    pagePath: "/book",
    attribution: { utm_source: "google", utm_medium: "cpc", utm_campaign: "spring" },
    ...overrides,
    cratio,
  };
}

// ---------------------------------------------------------------------------
test("settings: the server switch defaults to OFF and only the boolean true turns it on", () => {
  assert.equal(readCratioTestSettings(undefined).toggleAllowed, false);
  assert.equal(readCratioTestSettings({}).toggleAllowed, false);
  assert.equal(readCratioTestSettings({ cratio_test_toggle_allowed: "true" }).toggleAllowed, false, "string is not a switch");
  assert.equal(readCratioTestSettings({ cratio_test_toggle_allowed: 1 }).toggleAllowed, false);
  assert.equal(readCratioTestSettings({ cratio_test_toggle_allowed: true }).toggleAllowed, true);
  assert.deepEqual(Object.keys(readCratioTestSettings({ cratio_test_toggle_allowed: true, cratio_test_phones: ["9000000991"] })), ["toggleAllowed"], "the old phone list is ignored, not parsed");
});
test("decision: the server switch alone decides", () => {
  const off = readCratioTestSettings({ cratio_test_toggle_allowed: false });
  assert.equal(decideCratioDelivery(ALLOWED), "allowed");
  assert.equal(decideCratioDelivery(off), "toggle_off");
  assert.equal(decideCratioDelivery(readCratioTestSettings(undefined)), "toggle_off", "missing setting means off");
});test("switch OFF: NO Cratio lead is created", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const off = readCratioTestSettings({ cratio_test_toggle_allowed: false });
  const out = await capturePriceLead(db.client, input({ settings: off, url: URL_, send: s.send }));
  assert.equal(out.status, 200);
  assert.equal(out.body.cratioDelivery, "toggle_off");
  assert.equal(s.calls.length, 0);
});


test("switch ON: a capture is delivered with NO browser input about Cratio at all", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.cratioDelivery, "sent");
  assert.equal(s.calls.length, 1);
});

test("browser-supplied Cratio fields are ignored: a body flag cannot force delivery while the switch is OFF", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const off = readCratioTestSettings({ cratio_test_toggle_allowed: false });
  const out = await capturePriceLead(db.client, {
    ...input({ settings: off, url: URL_, send: s.send }),
    cratio_delivery: true,
    cratioDelivery: true,
    requested: true,
  });
  assert.equal(out.body.cratioDelivery, "toggle_off");
  assert.equal(s.calls.length, 0);
});
test("CRATIO_WEBHOOK_URL not configured: no delivery, capture still succeeds", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: null, send: s.send }));
  assert.equal(out.status, 200);
  assert.equal(out.body.cratioDelivery, "not_configured");
  assert.equal(s.calls.length, 0);
});

test("all conditions met: exactly ONE Cratio lead, with the lead's own details, recorded as sent", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.cratioDelivery, "sent");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, URL_);
  const p = s.calls[0].payload;
  assert.equal(p.email, "test.person@example.invalid");
  assert.equal(p.name, "Test Person");
  assert.equal(p.phone, `91${TEST_PHONE}`);
  assert.equal(p.adName, "Website Price Unlock");
  assert.equal(p.utm_source, "google", "attribution travels with the lead");
  assert.equal(p.utm_medium, "cpc");
  assert.ok(p.timestamp);
  assert.equal(db.tables.funnel_leads[0].cratio_sync_status, "sent");
});

test("a repeat capture of the same lead NEVER delivers a second Cratio lead", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  const first = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  const again = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  const newTab = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }, { clientSessionId: S2 }));
  assert.equal(first.body.cratioDelivery, "sent");
  assert.equal(again.body.cratioDelivery, "already_sent");
  assert.equal(newTab.body.cratioDelivery, "already_sent");
  assert.equal(s.calls.length, 1, "one Cratio lead per phone, however many submits or tabs");
});

test("two SIMULTANEOUS captures for the same lead deliver exactly once (atomic claim)", async () => {
  const db = createFakeFunnelDb();
  db.tables.lead_sessions.push(
    { id: "sA", client_session_id: S1, lead_id: null, experiment_variant: "gated" },
    { id: "sB", client_session_id: S2, lead_id: null, experiment_variant: "gated" },
  );
  const s = spy();
  const [a, b] = await Promise.all([
    capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }, { clientSessionId: S1 })),
    capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }, { clientSessionId: S2 })),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(s.calls.length, 1, "the claim must stop a double delivery");
  const outcomes = [a.body.cratioDelivery, b.body.cratioDelivery];
  assert.equal(outcomes.filter((o) => o === "sent").length, 1, "exactly one capture delivered");
  assert.ok(outcomes.every((o) => ["sent", "already_sent", "in_progress"].includes(o)), JSON.stringify(outcomes));
});

test("CRM failure: the capture STILL succeeds and prices unlock; the lead is marked failed", async () => {
  const db = createFakeFunnelDb();
  const s = spy({ ok: false });
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  assert.equal(out.status, 200, "a CRM outage must never block a price unlock");
  assert.ok(out.body.priceUnlockProof);
  assert.equal(out.body.cratioDelivery, "failed");
  assert.equal(db.tables.funnel_leads[0].cratio_sync_status, "failed");
});

test("CRM throws (network error): the capture still succeeds and the lead is marked failed", async () => {
  const db = createFakeFunnelDb();
  const s = spy({ throws: true });
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  assert.equal(out.status, 200);
  assert.equal(out.body.cratioDelivery, "failed");
  assert.equal(db.tables.funnel_leads[0].cratio_sync_status, "failed");
});

test("a FAILED delivery is retried on the next capture, then never again once sent", async () => {
  const db = createFakeFunnelDb();
  const bad = spy({ ok: false });
  const good = spy({ ok: true });
  await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: bad.send }));
  const retry = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: good.send }));
  assert.equal(retry.body.cratioDelivery, "sent");
  assert.equal(good.calls.length, 1);
  const after = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: good.send }));
  assert.equal(after.body.cratioDelivery, "already_sent");
  assert.equal(good.calls.length, 1);
});

test("the only outbound path is the injected CRM sender (no direct fetch, so no Google Sheet)", async () => {
  const db = createFakeFunnelDb();
  const s = spy();
  await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s.send }));
  assert.deepEqual(net.calls, [], "no direct fetch");
  assert.equal(s.calls.length, 1);
});

test("with the switch on, ANY number can be delivered (no phone list any more), still once per lead", async () => {
  const db = createFakeFunnelDb();
  const s1 = spy();
  const out = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s1.send }, { phone: "9123456789" }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.cratioDelivery, "sent");
  assert.equal(s1.calls.length, 1);
  assert.equal(s1.calls[0].payload.phone, "919123456789");
  const again = await capturePriceLead(db.client, input({ settings: ALLOWED, url: URL_, send: s1.send }, { phone: "9123456789" }));
  assert.equal(again.body.cratioDelivery, "already_sent");
  assert.equal(s1.calls.length, 1);
});

test("with the switch OFF, no number can be delivered", async () => {
  const db = createFakeFunnelDb();
  const s1 = spy();
  const off = readCratioTestSettings({ cratio_test_toggle_allowed: false });
  // One browser session per phone: a session is bound to a single identity.
  const cases = [["9123456789", S1], [TEST_PHONE, S2]];
  for (const [phone, sid] of cases) {
    const out = await capturePriceLead(db.client, input({ settings: off, url: URL_, send: s1.send }, { phone, clientSessionId: sid }));
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.cratioDelivery, "toggle_off");
  }
  assert.equal(s1.calls.length, 0);
});
