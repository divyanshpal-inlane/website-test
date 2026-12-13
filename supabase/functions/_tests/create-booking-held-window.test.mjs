// Execute the actual create-booking window validation without database writes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { candidateStartMinutes } from "../_shared/availability.ts";
import { windowDaysForHeldPlan } from "../_shared/classSchedulerFunnel.ts";
import { BookingError } from "../_shared/errors.ts";
import { addDaysISO, timeToMinutes } from "../_shared/validation.ts";

const source = readFileSync(new URL("../create-booking/index.ts", import.meta.url), "utf8");
const start = source.indexOf("      const todayIso = istTodayISO();");
const end = source.indexOf("      const dateStarts: string[] = [];", start);
assert.ok(start >= 0 && end > start, "locate the real booking-window validation");
const validation = source.slice(start, end);
const config = {
  booking_days_ahead: 14, slotStart: "06:00", slotEnd: "20:00",
  gridMinutes: 30, slotDurationMinutes: 60,
};
function validate(overrides = {}) {
  return runInNewContext(`${validation}\nwindowDays;`, {
    istTodayISO: () => "2026-12-12", addDaysISO, timeToMinutes,
    candidateStartMinutes, windowDaysForHeldPlan, BookingError, config,
    usingPreferredTimes: false, isClassScheduler: true,
    schedulerSettings: { enabled: true, horizonDays: 75 },
    softHoldContext: { lessons: [{ date: "2026-12-27" }, { date: "2027-01-05" }] },
    firstSlotRaw: { date: "2026-12-27", start: "12:00" },
    ...overrides,
  });
}

test("December 22 preference with held first lesson December 27 is accepted", () => {
  assert.equal(validate(), 24);
});
test("a held January start is accepted within the scheduler horizon", () => {
  assert.equal(validate({
    firstSlotRaw: { date: "2027-01-20", start: "09:00" },
    softHoldContext: { lessons: [{ date: "2027-01-20" }, { date: "2027-01-29" }] },
  }), 48);
});
test("ordinary bookings retain the 14-day limit", () => {
  for (const overrides of [
    { softHoldContext: null }, { isClassScheduler: false },
    { schedulerSettings: { enabled: false, horizonDays: 75 } },
  ]) assert.throws(() => validate(overrides), /outside the bookable range/);
  assert.equal(validate({
    softHoldContext: null, firstSlotRaw: { date: "2026-12-26", start: "12:00" },
  }), 14);
});
test("held plans still reject past, off-grid and outside-hours first lessons", () => {
  for (const firstSlotRaw of [
    { date: "2026-12-12", start: "12:00" },
    { date: "2026-12-27", start: "12:15" },
    { date: "2026-12-27", start: "20:00" },
  ]) assert.throws(() => validate({ firstSlotRaw }), /outside the bookable range/);
});
test("held plans cannot extend beyond the scheduler horizon", () => {
  assert.throws(() => validate({
    firstSlotRaw: { date: "2027-03-01", start: "12:00" },
    softHoldContext: { lessons: [{ date: "2027-03-01" }] },
  }), /outside the bookable range/);
});
