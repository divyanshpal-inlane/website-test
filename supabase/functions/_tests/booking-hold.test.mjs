// The reservation window of a booking: a customer who is paying keeps their times, one who is too late cannot pay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { HOLD_EXPIRED_MESSAGE, bookingHoldStatus, effectiveHoldStart, extendBookingHold, holdExpiresAtMs } from "../_shared/holdWindow.ts";

const T0 = new Date("2026-12-09T10:00:00Z");
const iso = (min) => new Date(T0.getTime() + min * 60_000).toISOString();

test("the window starts at the extension if there is one, else at creation", () => {
  assert.equal(effectiveHoldStart(iso(0), null), iso(0));
  assert.equal(effectiveHoldStart(iso(0), iso(8)), iso(8));
  assert.equal(effectiveHoldStart(null, null), null);
  assert.equal(holdExpiresAtMs(iso(0), null, 15), T0.getTime() + 15 * 60_000);
  assert.equal(holdExpiresAtMs(iso(0), iso(10), 15), T0.getTime() + 25 * 60_000);
  assert.equal(holdExpiresAtMs("junk", null, 15), null);
});

function fake({ lessons = true, booking = null, rpc = null } = {}) {
  return {
    from(table) {
      const api = {
        select: () => api,
        eq: () => api,
        limit: async () => ({ data: table === "Schedule" ? (lessons ? [{ id: 1 }] : []) : [], error: null }),
        maybeSingle: async () => ({ data: booking, error: null }),
      };
      return api;
    },
    rpc: async (name, args) => ({ data: rpc?.(name, args), error: null }),
  };
}

test("extend: alive hold is extended, expired hold is NOT revived, no lessons / not pending hold nothing", async () => {
  const alive = await extendBookingHold(fake({ rpc: () => ({ ok: true, expires_at: iso(10), extended: true }) }), "b");
  assert.deepEqual(alive, { ok: true, hold: true, expiresAt: iso(10), extended: true });
  assert.deepEqual(await extendBookingHold(fake({ rpc: () => ({ ok: false, error: "hold_expired" }) }), "b"), { ok: false, error: "hold_expired" });
  assert.deepEqual(await extendBookingHold(fake({ rpc: () => ({ ok: false, error: "not_pending" }) }), "b"), { ok: true, hold: false, reason: "not_pending" });
  assert.deepEqual(await extendBookingHold(fake({ lessons: false }), "b"), { ok: true, hold: false, reason: "no_lessons" });
});

test("status: read-only; alive until the window ends, then expired", async () => {
  const b = { status: "created", created_at: iso(0), hold_started_at: null };
  const at = (m) => new Date(T0.getTime() + m * 60_000);
  assert.deepEqual(await bookingHoldStatus(fake({ booking: b }), "b", 15, at(14)), { ok: true, hold: true, expiresAt: iso(15), extended: false });
  assert.deepEqual(await bookingHoldStatus(fake({ booking: b }), "b", 15, at(16)), { ok: false, error: "hold_expired" });
  assert.deepEqual(await bookingHoldStatus(fake({ booking: { ...b, hold_started_at: iso(10) } }), "b", 15, at(20)), { ok: true, hold: true, expiresAt: iso(25), extended: false });
  assert.deepEqual(await bookingHoldStatus(fake({ booking: { ...b, status: "confirmed" } }), "b", 15, at(99)), { ok: true, hold: false, reason: "not_pending" });
  assert.match(HOLD_EXPIRED_MESSAGE, /No payment was taken/);
});

// ───────── wiring (the files that matter, read as text) ─────────
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("payment is refused server-side after the window (test mode) and the window is read from the extension everywhere", () => {
  const approve = read("../approve-booking-payment/index.ts");
  assert.match(approve, /extendBookingHold\(client, bookingId\)[\s\S]{0,200}hold_expired/);
  assert.ok(approve.indexOf("extendBookingHold(client, bookingId)") < approve.indexOf('from("payments")') || !approve.includes('from("payments")'));
  assert.match(read("../_shared/queries.ts"), /hold_started_at/);
  assert.match(read("../create-booking/index.ts"), /hold_started_at/);
  assert.match(read("../change-booking-slot/index.ts"), /hold_started_at \|\| booking\.created_at/);
  assert.match(read("../../migrations/20261209160000_booking_hold_extension.sql"), /coalesce\(b\.hold_started_at, b\.created_at\)/);
});

test("the payment page: starts to pay only with a live hold, keeps it while paying, never throws a paying customer out", () => {
  const page = read("../../../src/pages/booking/ReviewPaymentPage.jsx");
  const pay = page.slice(page.indexOf("const handlePay"));
  assert.ok(pay.indexOf("extendBookingHold(booking.bookingId)") > 0 && pay.indexOf("extendBookingHold(booking.bookingId)") < pay.indexOf("approveBookingPayment("), "extended before any payment is taken");
  assert.match(page, /if \(!paying \|\| !holdBookingId\) return undefined;[\s\S]{0,400}setInterval\(beat, 60_000\)/);
  assert.match(page, /const handleReviewHoldExpired = \(\) => \{[\s\S]{0,300}if \(busyRef\.current\) return;/);
  assert.match(page, /const handleBookingHoldExpired = \(\) => \{\s*if \(busyRef\.current\) return;/);
  assert.match(page, /getBookingHoldStatus\(holdBookingId\)/);
  assert.match(page, /isHoldExpired\(e\) \|\| isHoldInvalid\(e\)\) \{\s*resetKey\(\);\s*setBookingResult\(null\);/);
});
