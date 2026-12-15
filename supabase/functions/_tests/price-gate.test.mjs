// Phase 2 — gated pricing: server-side price authorisation, A/B assignment,
// price masking and the price-unlock lead capture.
//
// Runs entirely against the in-memory funnel DB double (which enforces the
// real UNIQUE / CHECK constraints) and a network guard. No real database,
// Cratio or sheet is ever contacted.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createFakeFunnelDb, installNoNetworkGuard } from "./support/fakeFunnelDb.mjs";
import {
  readPricingExperimentConfig,
  unlockProof,
  verifyUnlockProof,
  resolvePricingAccess,
  applyPriceGate,
  normalizeIndianMobile,
  validateLeadFields,
  capturePriceLead,
} from "../_shared/priceGate.ts";
import { sanitizeProperties, isClientEvent } from "../_shared/funnelTaxonomy.ts";
import { resetRateLimits } from "../_shared/funnelStore.ts";

const SECRET = "test-secret-do-not-use-in-prod";
// STRICT mode (gate_requires_client_flag:false) is the go-live behaviour, so every
// security test below runs against it. Transition mode has its own tests at the end.
const ON = () => readPricingExperimentConfig({ enabled: true, gate_requires_client_flag: false });
const TRANSITION = () => readPricingExperimentConfig({ enabled: true });
const OFF = readPricingExperimentConfig({ enabled: false });

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const PHONE = "9876543210";

let net;
beforeEach(() => {
  resetRateLimits();
  net = installNoNetworkGuard();
});
afterEach(() => net.restore());

// ---------------------------------------------------------------------------
// 1. Kill switch and config parsing (fail-safe towards open pricing)
// ---------------------------------------------------------------------------
test("config: missing / malformed / non-boolean enabled is treated as OFF", () => {
  assert.equal(readPricingExperimentConfig(undefined).enabled, false);
  assert.equal(readPricingExperimentConfig(null).enabled, false);
  assert.equal(readPricingExperimentConfig("yes").enabled, false);
  assert.equal(readPricingExperimentConfig({ enabled: "true" }).enabled, false, "string 'true' must not enable");
  assert.equal(readPricingExperimentConfig({ enabled: 1 }).enabled, false);
  assert.equal(readPricingExperimentConfig({ enabled: true }).enabled, true);
});







// ---------------------------------------------------------------------------
// 3. resolvePricingAccess: the server-side decision table
// ---------------------------------------------------------------------------
test("access: experiment OFF -> open pricing, and NO database write", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: OFF, clientSessionId: S1, unlockProof: null, secret: SECRET });
  assert.deepEqual([access.gateActive, access.locked, access.reason], [false, false, "experiment_disabled"]);
  assert.equal(db.writes.length, 0, "kill switch must not touch the database");
});

test("access: gate on + no session id -> LOCKED (an unidentified request is locked)", async () => {
  const db = createFakeFunnelDb();
  for (const bad of [undefined, null, "", "not-a-uuid", 42, {}]) {
    const access = await resolvePricingAccess(db.client, { config: ON(50), clientSessionId: bad, unlockProof: null, secret: SECRET });
    assert.equal(access.locked, true, `session ${JSON.stringify(bad)} must be locked`);
    assert.equal(access.reason, "no_session");
  }
  assert.equal(db.count("lead_sessions"), 0, "an unidentifiable request must not create a session row");
});




test("access: gated + captured lead + valid proof -> UNLOCKED", async () => {
  const cap = await seedCapturedSession(S1);
  const access = await resolvePricingAccess(cap.db.client, {
    config: ON(100),
    clientSessionId: S1,
    unlockProof: await unlockProof(SECRET, S1, cap.leadId),
    secret: SECRET,
  });
  assert.deepEqual([access.gateActive, access.locked, access.reason], [true, false, "lead_captured"]);
});

test("access: gated + captured lead but NO proof -> LOCKED (client flag is not trusted)", async () => {
  const cap = await seedCapturedSession(S1);
  const access = await resolvePricingAccess(cap.db.client, {
    config: ON(100),
    clientSessionId: S1,
    unlockProof: undefined,
    secret: SECRET,
  });
  assert.equal(access.locked, true);
  assert.equal(access.reason, "proof_invalid");
});

test("access: a proof minted for ANOTHER session is rejected (cross-session access denied)", async () => {
  const cap = await seedCapturedSession(S1);
  const stolen = await unlockProof(SECRET, S2, cap.leadId);
  const access = await resolvePricingAccess(cap.db.client, { config: ON(100), clientSessionId: S1, unlockProof: stolen, secret: SECRET });
  assert.equal(access.locked, true, "a proof bound to S2 must not unlock S1");
  assert.equal(access.reason, "proof_invalid");
});

test("access: a proof for a DIFFERENT lead is rejected (forged lead id)", async () => {
  const cap = await seedCapturedSession(S1);
  const forged = await unlockProof(SECRET, S1, "99999999-9999-4999-8999-999999999999");
  const access = await resolvePricingAccess(cap.db.client, { config: ON(100), clientSessionId: S1, unlockProof: forged, secret: SECRET });
  assert.equal(access.locked, true);
});

test("access: a proof signed with the WRONG secret is rejected", async () => {
  const cap = await seedCapturedSession(S1);
  const wrong = await unlockProof("some-other-secret", S1, cap.leadId);
  const access = await resolvePricingAccess(cap.db.client, { config: ON(100), clientSessionId: S1, unlockProof: wrong, secret: SECRET });
  assert.equal(access.locked, true);
});

test("access: no PRICE_UNLOCK_SECRET configured -> LOCKED even with a captured lead (fail closed)", async () => {
  const cap = await seedCapturedSession(S1);
  const access = await resolvePricingAccess(cap.db.client, {
    config: ON(100),
    clientSessionId: S1,
    unlockProof: await unlockProof(SECRET, S1, cap.leadId),
    secret: null,
  });
  assert.equal(access.locked, true);
  assert.equal(access.reason, "secret_missing");
});

test("access: a database failure while deciding -> LOCKED (fail closed, never throws)", async () => {
  const broken = {
    from() {
      throw new Error("connection reset");
    },
  };
  const access = await resolvePricingAccess(broken, { config: ON(100), clientSessionId: S1, unlockProof: null, secret: SECRET });
  assert.equal(access.locked, true);
  assert.equal(access.reason, "lookup_failed");
});


test("access: an unlock proof is a 64-char hex HMAC and verifies only for its own pair", async () => {
  const p = await unlockProof(SECRET, S1, "lead-A");
  assert.match(p, /^[0-9a-f]{64}$/);
  assert.equal(await verifyUnlockProof(SECRET, S1, "lead-A", p), true);
  assert.equal(await verifyUnlockProof(SECRET, S1, "lead-B", p), false);
  assert.equal(await verifyUnlockProof(SECRET, S2, "lead-A", p), false);
  assert.equal(await verifyUnlockProof(SECRET, S1, "lead-A", p.toUpperCase()), true, "hex is case-insensitive");
  assert.equal(await verifyUnlockProof(SECRET, S1, "lead-A", ""), false);
  assert.equal(await verifyUnlockProof(SECRET, S1, "lead-A", undefined), false);
  assert.equal(await unlockProof(null, S1, "lead-A"), null, "no secret -> no proof can be minted");
});

// ---------------------------------------------------------------------------
// 4. Price masking of the catalogue payload
// ---------------------------------------------------------------------------
const CATALOGUE = [
  { id: "c1", name: "Comprehensive", price: 10500, totalLessons: 20 },
  { id: "c2", name: "Mini", price: 2000, totalLessons: 4 },
];

test("masking: a LOCKED gated payload contains no price field at all", () => {
  const masked = applyPriceGate(CATALOGUE, { gateActive: true, locked: true });
  for (const row of masked) {
    assert.equal("price" in row, false, `${row.id} must not carry a price`);
    assert.equal(row.priceLocked, true);
    assert.equal(row.name, CATALOGUE.find((c) => c.id === row.id).name, "non-price fields are kept");
  }
  assert.equal(JSON.stringify(masked).includes("10500"), false, "the number must not appear anywhere");
  assert.equal(JSON.stringify(masked).includes("2000"), false);
});

test("masking: an UNLOCKED gated payload keeps prices and flags priceLocked=false", () => {
  const open = applyPriceGate(CATALOGUE, { gateActive: true, locked: false });
  assert.equal(open[0].price, 10500);
  assert.equal(open[0].priceLocked, false);
});

test("masking: when the gate does not apply the payload is byte-for-byte unchanged (no new keys)", () => {
  const control = applyPriceGate(CATALOGUE, { gateActive: false, locked: false });
  assert.deepEqual(control, CATALOGUE);
  assert.equal("priceLocked" in control[0], false);
});

test("masking: does not mutate its input", () => {
  const input = structuredClone(CATALOGUE);
  applyPriceGate(input, { gateActive: true, locked: true });
  assert.deepEqual(input, CATALOGUE);
});

// ---------------------------------------------------------------------------
// 5. Mobile normalisation and field validation
// ---------------------------------------------------------------------------
test("mobile: accepts common Indian formats and normalises to 10 digits", () => {
  for (const raw of ["9876543210", "+919876543210", "919876543210", "09876543210", "98765 43210", "+91-98765-43210"]) {
    assert.equal(normalizeIndianMobile(raw), "9876543210", raw);
  }
});

test("mobile: rejects wrong length, non-Indian-mobile prefixes and non-strings", () => {
  for (const raw of ["12345", "5876543210", "0123456789", "98765432101", "abcdefghij", "", null, 9876543210]) {
    assert.equal(normalizeIndianMobile(raw), null, JSON.stringify(raw));
  }
});

test("validation: name, email and phone are checked and every bad field is reported", () => {
  const ok = validateLeadFields({ name: "  Asha   Rao ", email: "asha@example.com", phone: "+919876543210" });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.name, "Asha Rao", "whitespace collapsed");

  const bad = validateLeadFields({ name: "A", email: "nope", phone: "123" });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.fields.sort(), ["email", "name", "phone"]);

  assert.equal(validateLeadFields({ name: "R2D2", email: "a@b.co", phone: PHONE }).ok, false, "digits not allowed in names");
  assert.equal(validateLeadFields({ name: "Mary-Ann O'Neil", email: "a@b.co", phone: PHONE }).ok, true);
  assert.equal(validateLeadFields({ name: "Asha", email: "a@b.co ", phone: PHONE }).ok, true, "email trimmed");
  assert.equal(validateLeadFields({ name: "Asha", email: "a b@c.com", phone: PHONE }).ok, false, "no spaces in email");
});

// ---------------------------------------------------------------------------
// 6. The price-unlock lead capture
// ---------------------------------------------------------------------------
function capInput(overrides = {}) {
  return {
    config: ON(100),
    secret: SECRET,
    clientSessionId: S1,
    name: "Asha Rao",
    email: "asha@example.com",
    phone: PHONE,
    courseId: "f60e5fdb-787a-4b40-844d-4e66416a6c8f",
    pagePath: "/book",
    attribution: { utm_source: "google", utm_medium: "cpc" },
    userAgent: "Mozilla/5.0 (iPhone)",
    ...overrides,
  };
}

/** A browsing session row, as the first catalogue request would have left it. */
function seedSession(db, clientSessionId) {
  const row = {
    id: `sess-${clientSessionId.slice(0, 8)}`,
    client_session_id: clientSessionId,
    lead_id: null,
    first_utm_source: null,
    first_utm_medium: null,
    first_utm_campaign: null,
  };
  db.tables.lead_sessions.push(row);
  return { sessionRow: row };
}

async function seedCapturedSession(sessionId) {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ clientSessionId: sessionId }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const leadId = db.tables.funnel_leads[0].id;
  return { db, leadId, body: out.body };
}

test("capture: experiment OFF -> still captures the lead (older pages need one to hold times), with NO unlock proof", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ config: OFF }));
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.ok(!out.body.priceUnlockProof, "nothing is unlocked: prices are visible anyway");
  assert.equal(db.tables.funnel_leads.length, 1);
  assert.equal(db.tables.lead_sessions[0].lead_id, db.tables.funnel_leads[0].id, "the session is linked to the lead");
});

test("capture: experiment OFF still validates the details and writes nothing when they are bad", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ config: OFF, name: "", email: "bad", phone: "111" }));
  assert.equal(out.status, 422);
  assert.equal(db.writes.length, 0);
});

test("capture: invalid fields -> 422 with the offending field names and ZERO writes", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ name: "", email: "bad", phone: "111" }));
  assert.equal(out.status, 422);
  assert.equal(out.body.error.code, "validation_error");
  assert.deepEqual(out.body.error.fields.sort(), ["email", "name", "phone"]);
  assert.equal(db.writes.length, 0, "a rejected form must leave no trace");
});

test("capture: an invalid session id -> 422 and ZERO writes", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ clientSessionId: "nope" }));
  assert.equal(out.status, 422);
  assert.equal(out.body.error.code, "invalid_session");
  assert.equal(db.writes.length, 0);
});

test("capture: no server secret -> 503 and NO orphan lead is created", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput({ secret: null }));
  assert.equal(out.status, 503);
  assert.equal(out.body.error.code, "price_unlock_unavailable");
  assert.equal(db.count("funnel_leads"), 0, "no lead may be written when the unlock cannot be issued");
  assert.equal(db.count("lead_sessions"), 0);
});

test("entry capture blocks a returning callback phone before creating a new session or lead", async () => {
  const db = createFakeFunnelDb({
    funnel_leads: [{ id: "prior-lead", phone_normalized: PHONE }],
    funnel_callback_requests: [{ lead_id: "prior-lead", reason: "2w_other_state", answers: {} }],
  });
  const out = await capturePriceLead(db.client, capInput({ entry: true, phone: `+91 ${PHONE}` }));
  assert.equal(out.status, 409);
  assert.equal(out.body.error.code, "callback_already_requested");
  assert.equal(db.count("funnel_leads"), 1);
  assert.equal(db.count("lead_sessions"), 0);
});

test("capture: NEW lead -> created, session linked, pre-capture events stitched, one lead_captured, proof issued", async () => {
  const db = createFakeFunnelDb();
  // Pre-capture activity from the same session (recorded by track-event).
  const { sessionRow } = seedSession(db, S1);
  db.tables.lead_events.push(
    { id: "e1", session_id: sessionRow.id, lead_id: null, event_name: "home_viewed", client_event_id: "c:1", occurred_at: "2026-11-01T10:00:00Z", properties: {} },
    { id: "e2", session_id: sessionRow.id, lead_id: null, event_name: "course_list_viewed", client_event_id: "c:2", occurred_at: "2026-11-01T10:01:00Z", properties: {} },
    { id: "e3", session_id: sessionRow.id, lead_id: null, event_name: "price_unlock_attempted", client_event_id: "c:3", occurred_at: "2026-11-01T10:02:00Z", properties: {} },
  );

  const out = await capturePriceLead(db.client, capInput());
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.pricesUnlocked, true);
  assert.equal(out.body.matchedExistingLead, false);
  assert.equal(out.body.duplicateCapture, false);

  assert.equal(db.count("funnel_leads"), 1);
  const lead = db.tables.funnel_leads[0];
  assert.equal(lead.phone_normalized, PHONE);
  assert.equal(lead.name, "Asha Rao");
  assert.equal(lead.email, "asha@example.com");
  assert.equal(lead.lead_state, "captured", "lead state advances new -> captured");
  assert.equal(lead.phone_verified_at, null, "capture must never mark the phone verified");

  const session = db.tables.lead_sessions.find((s) => s.id === sessionRow.id);
  assert.equal(session.lead_id, lead.id, "session is stitched to the lead");

  const stitched = db.tables.lead_events.filter((e) => e.session_id === sessionRow.id);
  assert.equal(stitched.length, 4, "3 pre-capture events + lead_captured, no duplicates created");
  assert.ok(stitched.slice(0, 3).every((e) => e.lead_id === lead.id), "pre-capture events back-stitched");
  assert.equal(stitched.filter((e) => e.event_name === "lead_captured").length, 1);
  assert.equal(stitched.find((e) => e.event_name === "home_viewed").occurred_at, "2026-11-01T10:00:00Z", "original timestamps preserved");

  const captured = stitched.find((e) => e.event_name === "lead_captured");
  assert.equal(captured.properties.capture_source, "course_price_unlock");
  assert.equal(captured.properties.course_id, "f60e5fdb-787a-4b40-844d-4e66416a6c8f");

  assert.equal(out.body.priceUnlockProof, await unlockProof(SECRET, S1, lead.id));
  assert.equal("leadId" in out.body, false, "the lead id is not returned to the browser");
});

test("capture: EXISTING lead matched by a different phone format -> no new lead, empty fields filled, non-empty kept", async () => {
  const db = createFakeFunnelDb();
  db.tables.funnel_leads.push({
    id: "lead-old",
    phone_normalized: PHONE,
    phone: "+919876543210",
    name: "Asha R.",
    email: null,
    session_id: null,
    lead_state: "new",
    utm_source: "meta",
    first_utm_source: "meta",
  });
  const out = await capturePriceLead(db.client, capInput({ phone: "+91 98765 43210", name: "Asha Rao", email: "asha@example.com" }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.matchedExistingLead, true);
  assert.equal(db.count("funnel_leads"), 1, "no duplicate lead for the same phone");
  const lead = db.tables.funnel_leads[0];
  assert.equal(lead.name, "Asha R.", "an existing non-empty name is never overwritten");
  assert.equal(lead.email, "asha@example.com", "an empty email is filled");
  assert.equal(lead.utm_source, "meta", "first/last-touch attribution is not rewritten by a capture");
  assert.equal(lead.first_utm_source, "meta");
});

test("capture: repeat submission from the SAME session -> idempotent, one lead, one lead_captured", async () => {
  const db = createFakeFunnelDb();
  const first = await capturePriceLead(db.client, capInput());
  const second = await capturePriceLead(db.client, capInput());
  assert.equal(first.status, 200);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.duplicateCapture, true);
  assert.equal(db.count("funnel_leads"), 1);
  assert.equal(db.count("lead_events", (e) => e.event_name === "lead_captured"), 1, "exactly one lead_captured");
  assert.equal(first.body.priceUnlockProof, second.body.priceUnlockProof, "the proof is stable across retries");
});

test("capture: two SIMULTANEOUS first submissions for the same phone -> exactly one lead row", async () => {
  const db = createFakeFunnelDb();
  db.tables.lead_sessions.push(
    { id: "sA", client_session_id: S1, lead_id: null },
    { id: "sB", client_session_id: S2, lead_id: null },
  );
  const [a, b] = await Promise.all([
    capturePriceLead(db.client, capInput({ clientSessionId: S1 })),
    capturePriceLead(db.client, capInput({ clientSessionId: S2 })),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(db.count("funnel_leads"), 1, "the unique phone key collapses the race into one lead");
  const leadId = db.tables.funnel_leads[0].id;
  assert.equal(db.count("lead_events", (e) => e.event_name === "lead_captured" && e.lead_id === leadId), 1);
  for (const s of db.tables.lead_sessions) assert.equal(s.lead_id, leadId, "both sessions stitched to the single lead");
});

test("capture: a session already bound to lead A cannot identify as a DIFFERENT phone -> 409, no new lead", async () => {
  const cap = await seedCapturedSession(S1);
  const out = await capturePriceLead(cap.db.client, capInput({ phone: "9123456789", email: "other@example.com", name: "Other Person" }));
  assert.equal(out.status, 409);
  assert.equal(out.body.error.code, "session_identity_conflict");
  assert.equal(cap.db.count("funnel_leads"), 1, "the rejected identity must not create a lead");
  assert.equal(cap.db.tables.funnel_leads[0].name, "Asha Rao", "the original lead is untouched");
});

test("capture: a second browser session (new tab) for an EXISTING lead -> matched, linked, no duplicate lead_captured", async () => {
  const cap = await seedCapturedSession(S1);
  const out = await capturePriceLead(cap.db.client, capInput({ clientSessionId: S2 }));
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.matchedExistingLead, true);
  assert.equal(out.body.duplicateCapture, true, "a lead can only have one lead_captured event");
  assert.equal(cap.db.count("funnel_leads"), 1);
  const s2 = cap.db.tables.lead_sessions.find((s) => s.client_session_id === S2);
  assert.equal(s2.lead_id, cap.leadId);
  assert.equal(out.body.priceUnlockProof, await unlockProof(SECRET, S2, cap.leadId));
});

test("capture: NO outbound network call of any kind (Cratio / Google Sheet stay disabled)", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput());
  assert.equal(out.status, 200);
  const again = await capturePriceLead(db.client, capInput({ clientSessionId: S2 }));
  assert.equal(again.status, 200);
  assert.deepEqual(net.calls, [], "the price-unlock capture must never call an external destination");
});

test("capture: the unlock proof issued by capture validates through the real access check", async () => {
  const db = createFakeFunnelDb();
  const out = await capturePriceLead(db.client, capInput());
  const access = await resolvePricingAccess(db.client, {
    config: ON(100),
    clientSessionId: S1,
    unlockProof: out.body.priceUnlockProof,
    secret: SECRET,
  });
  assert.equal(access.locked, false, "a successful capture must unlock prices end-to-end");
  const other = await resolvePricingAccess(db.client, {
    config: ON(100),
    clientSessionId: S3,
    unlockProof: out.body.priceUnlockProof,
    secret: SECRET,
  });
  assert.equal(other.locked, true, "the same proof must not unlock a different session");
});

// ---------------------------------------------------------------------------
// 7. Event contract for the Phase 2 properties
// ---------------------------------------------------------------------------
test("events: Phase 2 properties survive sanitisation and the removed A/B property is dropped", () => {
  const { properties } = sanitizeProperties("price_unlock_attempted", {
    course_id: "c1",
    experiment_variant: "gated",
    email: "must-be-dropped@example.com",
  });
  assert.equal(properties.course_id, "c1");
  assert.equal("experiment_variant" in properties, false, "the A/B variant is no longer an allowed property");
  assert.equal("email" in properties, false, "PII is dropped even if sent");

  const dismissed = sanitizeProperties("lead_sheet_dismissed", { course_id: "c1", experiment_variant: "gated" }).properties;
  assert.equal(dismissed.course_id, "c1");
  assert.equal("experiment_variant" in dismissed, false);
  const listed = sanitizeProperties("course_list_viewed", { course_ids: "a,b", experiment_variant: "control" }).properties;
  assert.equal(listed.course_ids, "a,b");
  assert.equal("experiment_variant" in listed, false);
});

test("events: lead_captured stays server-only; the browser cannot forge a capture", () => {
  assert.equal(isClientEvent("lead_captured"), false);
  assert.equal(isClientEvent("price_unlock_attempted"), true);
  assert.equal(isClientEvent("lead_sheet_dismissed"), true);
});

// ---------------------------------------------------------------------------
// 8. Harness self-check: the fake DB must enforce the real constraints, or the
//    idempotency / race assertions above would be meaningless.
// ---------------------------------------------------------------------------
test("harness: the fake DB rejects duplicate session ids, duplicate phones and a second lead_captured per lead", async () => {
  const db = createFakeFunnelDb();
  const s = await db.client.from("lead_sessions").insert({ client_session_id: S1 }).select("*").maybeSingle();
  assert.equal(s.error, null);
  const dup = await db.client.from("lead_sessions").insert({ client_session_id: S1 }).select("*").maybeSingle();
  assert.equal(dup.error?.code, "23505", "duplicate client_session_id must be a unique violation");

  await db.client.from("funnel_leads").insert({ phone_normalized: PHONE }).select("*").maybeSingle();
  const dupLead = await db.client.from("funnel_leads").insert({ phone_normalized: PHONE }).select("*").maybeSingle();
  assert.equal(dupLead.error?.code, "23505");

  const ev = (cid) => ({ session_id: "s", lead_id: "L1", event_name: "lead_captured", client_event_id: cid, properties: {} });
  assert.equal((await db.client.from("lead_events").insert(ev("a")).select("*").maybeSingle()).error, null);
  const second = await db.client.from("lead_events").insert(ev("b")).select("*").maybeSingle();
  assert.equal(second.error?.code, "23505", "a second lead_captured for the same lead must be rejected");
});


// ---------------------------------------------------------------------------
// 9. Catalogue response policy (what get-booking-config actually sends)
// ---------------------------------------------------------------------------
import { catalogueCachePolicy, catalogueGateApplies, buildPriceGatedCatalogue } from "../_shared/priceGate.ts";

const LEGACY_COURSES = CATALOGUE;
const LEGACY_ADDONS = [{ id: "ad1", code: "rto_2w_ll_dl", price: 1800 }];

test("catalogue: experiment OFF keeps the original public cache header exactly", () => {
  assert.deepEqual(catalogueCachePolicy(false), { "Cache-Control": "public, max-age=60, s-maxage=60" });
});

test("catalogue: experiment ON is never publicly cacheable (payload varies per session)", () => {
  assert.deepEqual(catalogueCachePolicy(true), { "Cache-Control": "private, no-store" });
});

test("catalogue: gate not applying returns the pre-Phase-2 shape and values untouched", () => {
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, { gateActive: false, locked: false, reason: "experiment_disabled", sessionId: null });
  assert.equal(out.courses, LEGACY_COURSES, "rows are passed through, not copied or masked");
  assert.equal(out.addons, LEGACY_ADDONS);
  assert.deepEqual(out.pricing, { currency: "INR" }, "no gate keys leak into an ungated payload");
});

test("catalogue: ANONYMOUS request with the experiment ON -> no price in the serialised response", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: ON(100), clientSessionId: undefined, unlockProof: undefined, secret: SECRET });
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, access);
  const wire = JSON.stringify(out);
  assert.equal(/"price"\s*:/.test(wire), false, "no price key may reach an anonymous client");
  assert.equal(wire.includes("10500") || wire.includes("1800"), false, "no price value may reach an anonymous client");
  assert.deepEqual(out.pricing, { currency: "INR", priceLocked: true });
  assert.ok(out.courses.every((c) => c.priceLocked === true));
});


test("catalogue: an UNLOCKED gated session gets prices back with priceLocked=false", async () => {
  const cap = await seedCapturedSession(S1);
  const access = await resolvePricingAccess(cap.db.client, {
    config: ON(100),
    clientSessionId: S1,
    unlockProof: await unlockProof(SECRET, S1, cap.leadId),
    secret: SECRET,
  });
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, access);
  assert.equal(out.courses[0].price, 10500);
  assert.equal(out.courses[0].priceLocked, false);
  assert.deepEqual(out.pricing, { currency: "INR", priceLocked: false });
});

// ---------------------------------------------------------------------------
// 10. Consistency: a failed session link must never produce an unlock proof
// ---------------------------------------------------------------------------
test("capture: if the session->lead link fails, NO proof is issued (no 'unlocked then locked again')", async () => {
  const db = createFakeFunnelDb();
  // Wrap the client so that linking the session to the lead fails, like a
  // transient database error on the lead_sessions update.
  const flaky = {
    from(table) {
      const real = db.client.from(table);
      if (table !== "lead_sessions") return real;
      const wrap = Object.create(real);
      wrap.update = (payload) => {
        if ("lead_id" in payload) {
          const failing = {
            eq: () => failing,
            is: () => failing,
            select: () => failing,
            maybeSingle: async () => ({ data: null, error: { code: "08006", message: "connection failure" } }),
            then: (res) => Promise.resolve({ data: null, error: { code: "08006", message: "connection failure" } }).then(res),
          };
          return failing;
        }
        return real.update(payload);
      };
      return wrap;
    },
  };
  const out = await capturePriceLead(flaky, capInput());
  assert.equal(out.status, 500);
  assert.equal("priceUnlockProof" in out.body, false, "no proof may be returned for an unlinked session");
  assert.equal(db.tables.lead_sessions.find((s) => s.client_session_id === S1)?.lead_id ?? null, null);

  // The retry completes the link and only then issues a proof.
  const retry = await capturePriceLead(db.client, capInput());
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.ok(retry.body.priceUnlockProof);
  assert.equal(db.count("funnel_leads"), 1, "the retry reuses the lead; nothing is duplicated");
  const access = await resolvePricingAccess(db.client, { config: ON(100), clientSessionId: S1, unlockProof: retry.body.priceUnlockProof, secret: SECRET });
  assert.equal(access.locked, false);
});


// ---------------------------------------------------------------------------
// 11. TEMPORARY transition mode (gate_requires_client_flag, default true)
//     The live website sends no flag and must never be gated or written to.
// ---------------------------------------------------------------------------
test("transition: the setting defaults to TRUE and only an explicit false makes the gate strict", () => {
  assert.equal(readPricingExperimentConfig({ enabled: true }).requireClientFlag, true);
  assert.equal(readPricingExperimentConfig({ enabled: true, gate_requires_client_flag: "false" }).requireClientFlag, true, "a string is not false");
  assert.equal(readPricingExperimentConfig({ enabled: true, gate_requires_client_flag: 0 }).requireClientFlag, true);
  assert.equal(readPricingExperimentConfig({ enabled: true, gate_requires_client_flag: false }).requireClientFlag, false);
});

test("transition: a LEGACY client (no flag) is never locked, even at 100% gated, and nothing is written", async () => {
  const db = createFakeFunnelDb();
  for (const flag of [undefined, null, false, "true", 1, {}]) {
    const access = await resolvePricingAccess(db.client, { config: TRANSITION(100), clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: flag });
    assert.equal(access.locked, false, `flag ${JSON.stringify(flag)} must not be gated`);
    assert.equal(access.reason, "legacy_client");
  }
  assert.equal(db.writes.length, 0, "a legacy request must not create a session row");
});

test("transition: a client announcing support IS gated (only the boolean true counts)", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: TRANSITION(100), clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: true });
  assert.deepEqual([access.gateActive, access.locked, access.reason], [true, true, "not_captured"]);
});

test("transition: STRICT mode ignores the flag, so omitting it no longer bypasses the gate", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: ON(100), clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: undefined });
  assert.equal(access.locked, true, "at go-live the gate must not depend on a client flag");
  assert.equal(access.reason, "not_captured");
});

test("transition: with the experiment OFF the flag changes nothing", async () => {
  const db = createFakeFunnelDb();
  const off = readPricingExperimentConfig({ enabled: false });
  const access = await resolvePricingAccess(db.client, { config: off, clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: true });
  assert.equal(access.reason, "experiment_disabled");
  assert.equal(access.locked, false);
});

test("transition: a legacy client gets the pre-Phase-2 response (open prices, original public cache header)", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: TRANSITION(100), clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: undefined });
  const applies = catalogueGateApplies(access);
  assert.equal(applies, false);
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, access);
  assert.equal(out.courses, LEGACY_COURSES, "rows untouched");
  assert.deepEqual(out.pricing, { currency: "INR" }, "no gate keys for a legacy client");
  assert.deepEqual(catalogueCachePolicy(applies), { "Cache-Control": "public, max-age=60, s-maxage=60" });
});

test("transition: a flagged client gets the gated, non-cacheable response", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: TRANSITION(100), clientSessionId: S1, unlockProof: null, secret: SECRET, clientSupportsGate: true });
  const applies = catalogueGateApplies(access);
  assert.equal(applies, true);
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, access);
  assert.equal(/"price"s*:/.test(JSON.stringify(out)), false);
  assert.deepEqual(catalogueCachePolicy(applies), { "Cache-Control": "private, no-store" });
});

// ---------------------------------------------------------------------------
// 12. The A/B machinery is gone: no variant is ever assigned, stored or exposed
// ---------------------------------------------------------------------------
test("config: only the gate switch and the transition flag remain (no split, no experiment key)", () => {
  const cfg = readPricingExperimentConfig({ enabled: true, gated_percent: 50, experiment_key: "exp_x" });
  assert.deepEqual(Object.keys(cfg).sort(), ["enabled", "requireClientFlag"], "old A/B settings are ignored, not parsed");
});

test("A/B removed: resolving access never writes a variant to the session", async () => {
  const db = createFakeFunnelDb();
  await resolvePricingAccess(db.client, { config: ON(), clientSessionId: S1, unlockProof: null, secret: SECRET });
  const row = db.tables.lead_sessions.find((r) => r.client_session_id === S1);
  assert.ok(row, "the session row is still created (needed to link the lead)");
  assert.equal(row.experiment_variant, null, "no variant assigned");
  assert.equal(row.experiment_key, null);
  assert.equal(row.experiment_assigned_at, null);
});

test("A/B removed: an old setting with gated_percent 0 no longer turns the gate off for a session", async () => {
  const db = createFakeFunnelDb();
  const cfg = readPricingExperimentConfig({ enabled: true, gated_percent: 0, gate_requires_client_flag: false });
  const access = await resolvePricingAccess(db.client, { config: cfg, clientSessionId: S1, unlockProof: null, secret: SECRET });
  assert.equal(access.locked, true, "the percentage no longer exists; the gate applies to everyone it reaches");
});

test("A/B removed: neither the access decision, the catalogue pricing block nor a capture exposes a variant", async () => {
  const db = createFakeFunnelDb();
  const access = await resolvePricingAccess(db.client, { config: ON(), clientSessionId: S1, unlockProof: null, secret: SECRET });
  assert.equal("variant" in access, false);
  const out = buildPriceGatedCatalogue(LEGACY_COURSES, LEGACY_ADDONS, access);
  assert.equal("variant" in out.pricing, false);
  const cap = await capturePriceLead(db.client, capInput());
  assert.equal(cap.status, 200, JSON.stringify(cap.body));
  assert.equal("experimentVariant" in cap.body, false);
  const captured = db.tables.lead_events.find((e) => e.event_name === "lead_captured");
  assert.equal("experiment_variant" in captured.properties, false);
});
