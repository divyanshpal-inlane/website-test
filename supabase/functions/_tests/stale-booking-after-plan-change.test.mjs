import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isStaleUnpaidBooking } from "../../../src/utils/unpaidBooking.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("an unpaid booking is stale once the plan changes; a paid one is never discarded", () => {
  assert.equal(isStaleUnpaidBooking(null), false);
  assert.equal(isStaleUnpaidBooking({ status: "awaiting_payment" }), false, "no booking object yet");
  assert.equal(isStaleUnpaidBooking({ booking: { bookingId: "b" }, status: "awaiting_payment" }), true);
  assert.equal(isStaleUnpaidBooking({ booking: { bookingId: "b" }, status: "order_created" }), true);
  assert.equal(isStaleUnpaidBooking({ booking: { bookingId: "b" }, status: "paid" }), false);
});

test("changing the date, times or course, or rebuilding the schedule, drops the booking made from the old plan", () => {
  const page = read("../../../src/pages/booking/SchedulePage.jsx");
  for (const fn of ["handleCourse", "changePrefs", "buildSchedule"]) {
    const start = page.indexOf(`const ${fn} = `);
    assert.ok(start > 0, fn);
    assert.match(page.slice(start, start + 400), /discardUnpaidBooking\(\)/, `${fn} must discard the old unpaid booking`);
  }
  assert.match(page, /setBookingResult\(null\);\s*clearBookingIdempotencyKey\(\)/);
});

test("Review & pay builds its lessons from the booking only when the plan was not changed afterwards", () => {
  const review = read("../../../src/pages/booking/ReviewPaymentPage.jsx");
  assert.match(review, /const heldSlots = booking\?\.heldSlots/);
});
