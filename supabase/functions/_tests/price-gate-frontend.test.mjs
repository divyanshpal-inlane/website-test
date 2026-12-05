// Phase 2 — browser-side pure modules: the unlock form's validation (mirrors the
// server rules) and the proof store (sessionStorage, bound to one session id).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { normalizeIndianMobile, validateUnlockForm } from "../../../src/utils/leadCaptureValidation.js";
import {
  clearPriceUnlockProof,
  getPriceUnlockProof,
  setPriceUnlockProof,
} from "../../../src/utils/priceUnlockSession.js";

// A minimal sessionStorage double installed on a fake window.
function installFakeWindow({ throwOnAccess = false } = {}) {
  const data = new Map();
  const storage = {
    getItem: (k) => {
      if (throwOnAccess) throw new Error("SecurityError");
      return data.has(k) ? data.get(k) : null;
    },
    setItem: (k, v) => {
      if (throwOnAccess) throw new Error("QuotaExceededError");
      data.set(k, String(v));
    },
    removeItem: (k) => data.delete(k),
  };
  globalThis.window = { sessionStorage: storage };
  return data;
}

beforeEach(() => {
  clearPriceUnlockProof();
  installFakeWindow();
});

const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

// ---------------------------------------------------------------------------
test("form: a complete, valid form has no errors", () => {
  assert.deepEqual(validateUnlockForm({ name: "Asha Rao", phone: "9876543210", email: "asha@example.com" }), {});
  assert.deepEqual(validateUnlockForm({ name: "Asha Rao", phone: "+91 98765 43210", email: " asha@example.com " }), {});
});

test("form: every empty field is reported, with a customer-facing message", () => {
  const errors = validateUnlockForm({ name: "", phone: "", email: "" });
  assert.deepEqual(Object.keys(errors).sort(), ["email", "name", "phone"]);
  assert.match(errors.name, /full name/i);
  assert.match(errors.phone, /10-digit/i);
  assert.match(errors.email, /email/i);
});

test("form: an invalid mobile, name or email is flagged individually", () => {
  assert.ok(validateUnlockForm({ name: "Asha", phone: "12345", email: "a@b.co" }).phone);
  assert.ok(validateUnlockForm({ name: "Asha", phone: "5876543210", email: "a@b.co" }).phone, "must start 6-9");
  assert.ok(validateUnlockForm({ name: "R2D2", phone: "9876543210", email: "a@b.co" }).name);
  assert.ok(validateUnlockForm({ name: "Asha", phone: "9876543210", email: "not-an-email" }).email);
});

test("form: the client rule matches the server's mobile normalisation", () => {
  for (const raw of ["9876543210", "+919876543210", "919876543210", "09876543210", "98765 43210"]) {
    assert.equal(normalizeIndianMobile(raw), "9876543210", raw);
  }
  assert.equal(normalizeIndianMobile("abc"), null);
  assert.equal(normalizeIndianMobile(null), null);
});

// ---------------------------------------------------------------------------
test("proof: returned only for the session it was stored for", () => {
  setPriceUnlockProof(SID, "proof-abc");
  assert.equal(getPriceUnlockProof(SID), "proof-abc");
  assert.equal(getPriceUnlockProof(OTHER), null, "a proof must never be sent for another session");
  assert.equal(getPriceUnlockProof(null), null);
});

test("proof: survives a page refresh — a fresh module instance reads it back from sessionStorage", async () => {
  const data = installFakeWindow();
  setPriceUnlockProof(SID, "proof-abc");
  assert.equal(data.get("lane_price_unlock_proof"), "proof-abc");
  // A cache-busted import is a brand-new module instance with empty memory,
  // i.e. exactly what a page reload gives us. Only storage can answer now.
  const fresh = await import("../../../src/utils/priceUnlockSession.js?reload=1");
  assert.equal(fresh.getPriceUnlockProof(SID), "proof-abc");
  assert.equal(fresh.getPriceUnlockProof(OTHER), null);
  fresh.clearPriceUnlockProof();
  assert.equal(data.has("lane_price_unlock_proof"), false, "clear removes the stored proof");
});

test("proof: empty or non-string values are ignored", () => {
  setPriceUnlockProof(SID, "");
  setPriceUnlockProof(SID, undefined);
  setPriceUnlockProof(SID, { not: "a string" });
  assert.equal(getPriceUnlockProof(SID), null);
});

test("proof: blocked storage degrades to memory for the current page view only", () => {
  installFakeWindow({ throwOnAccess: true });
  setPriceUnlockProof(SID, "proof-mem");
  assert.equal(getPriceUnlockProof(SID), "proof-mem");
  assert.equal(getPriceUnlockProof(OTHER), null);
});

