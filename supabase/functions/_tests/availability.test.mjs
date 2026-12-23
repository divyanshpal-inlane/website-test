import { test } from "node:test";
import { instructorCalendarBlocks } from "../_shared/instructorCalendar.ts";
import assert from "node:assert/strict";
import {
  candidateStartMinutes,
  isTimeUnavailable,
  evaluateSlot,
  buildInstructorFreeGrid,
  pickBestInstructor,
  computeAvailableSlots,
  areaEligibleInstructors,
  haversineKm,
} from "../_shared/availability.ts";

const SLOT_CONFIG = {
  slotStart: "06:00",
  slotEnd: "20:00",
  gridMinutes: 30,
  slotDurationMinutes: 60,
};

function instructor(id, overrides = {}) {
  return {
    id,
    areas: ["area-a"],
    gender: null,
    ...overrides,
  };
}

const INPUT = (instructors, overrides = {}) => ({
  instructors,
  learnerArea: "area-a",
  learner: null,
  slotConfig: SLOT_CONFIG,
  ...overrides,
});

const DATE = "2026-09-10"; // Thursday

test("both scheduling paths reject a lesson overlapping a mixed-date range", () => {
  const date = "2027-01-02";
  const instr = instructor("i", { unavailability: [{
    booked_date: "2027-01-01", all_day: true,
    start_date: "2027-01-01", end_date: "2027-01-03",
    range_start_time: "14:00", range_end_time: "15:00",
  }] });
  const input = INPUT([instr], { dates: [date] });
  const free = buildInstructorFreeGrid(input, [instr]).get("i").get(date);
  for (const [start, minute, expected] of [["13:00", 780, true], ["13:30", 810, false], ["14:00", 840, false], ["15:00", 900, true]]) {
    assert.equal(evaluateSlot(input, { date, start }).ok, expected, start);
    assert.equal(free.includes(minute), expected, start);
  }
  assert.equal(evaluateSlot(input, { date: "2027-01-01", start: "13:00" }).ok, true, "stale all_day flag is ignored");
  assert.equal(evaluateSlot(input, { date: "2027-01-04", start: "14:00" }).ok, true);
});

test("calendar blocks have no travel buffer; another learner's class does", () => {
  const date = DATE;
  const instr = instructor("i");
  const options = { dates: [date], gapMinutes: 30 };
  const scenarios = [
    ["manual unavailability", { unavailability: [{ booked_date: date, booked_start_time: "17:00", booked_end_time: "18:00" }] }],
    ["approved leave", { instructor_leave_request: [{ status: "approved", from_date: date, to_date: date, all_day: false, start_time: "17:00", end_time: "18:00" }] }],
    ["imported event", { imported_calendar_events: [{ start: { dateTime: `${date}T11:30:00Z` }, end: { dateTime: `${date}T12:30:00Z` } }] }],
  ];
  const verify = (input, start, minute, expected, label) => {
    assert.equal(evaluateSlot(input, { date, start }).ok, expected, label);
    assert.equal(buildInstructorFreeGrid(input, input.instructors).get("i").get(date).includes(minute), expected, label);
  };
  for (const [label, data] of scenarios) {
    const input = INPUT([{ ...instr, unavailability: instructorCalendarBlocks(data) }], options);
    verify(input, "16:00", 960, true, label);
    verify(input, "16:30", 990, false, label);
    verify(input, "17:30", 1050, false, label);
    verify(input, "18:00", 1080, true, label);
  }
  const holdOrLesson = { instructorId: "i", date, startMinute: 1020, endMinute: 1080, ownerBookingId: "other" };
  for (const status of ["booked", "tentative", "soft_hold"]) {
    const input = INPUT([instr], { ...options, blocks: [{ ...holdOrLesson, status }] });
    verify(input, "15:30", 930, true, status);
    verify(input, "16:00", 960, false, status);
    verify(input, "18:00", 1080, false, status);
    verify(input, "18:30", 1110, true, status);
  }
  const sameBooking = INPUT([instr], { ...options, excludeBookingId: "other", blocks: [{ ...holdOrLesson, status: "booked" }] });
  verify(sameBooking, "17:30", 1050, false, "same booking cannot overlap");
  verify(sameBooking, "18:00", 1080, true, "same booking can be consecutive");
});

test("candidateStartMinutes builds a 30-min grid for 60-min lessons 06:00-20:00", () => {
  const minutes = candidateStartMinutes(SLOT_CONFIG);
  assert.equal(minutes[0], 360); // 06:00
  assert.equal(minutes[minutes.length - 1], 1140); // 19:00 (19:00+60min <= 20:00)
  assert.ok(minutes.includes(390)); // 06:30
  assert.ok(minutes.length <= 28);
});

test("isTimeUnavailable handles all web-app shapes (1-4 port)", () => {
  // single-day time-bound (web-app case 1)
  const dayRange = [{ booked_date: DATE, booked_start_time: "12:00", booked_end_time: "14:00" }];
  assert.equal(isTimeUnavailable(dayRange, DATE, "thursday", 720), true);
  assert.equal(isTimeUnavailable(dayRange, DATE, "thursday", 660), false);

  // recurring weekly all-day
  const weekly = [{ day_of_week: "thursday", all_day: true }];
  assert.equal(isTimeUnavailable(weekly, DATE, "thursday", 360), true);
  assert.equal(isTimeUnavailable(weekly, DATE, "friday", 360), false);

  // recurring weekly timed
  const weeklyTimed = [{ day_of_week: "thursday", booked_start_time: "09:00", booked_end_time: "11:00" }];
  assert.equal(isTimeUnavailable(weeklyTimed, DATE, "thursday", 540), true);
  assert.equal(isTimeUnavailable(weeklyTimed, DATE, "thursday", 720), false);

  // date range, timed
  const range = [
    {
      start_date: "2026-09-01",
      end_date: "2026-09-30",
      range_start_time: "18:00",
      range_end_time: "20:00",
    },
  ];
  assert.equal(isTimeUnavailable(range, DATE, "thursday", 1110), true);
  assert.equal(isTimeUnavailable(range, DATE, "thursday", 720), false);

  assert.equal(isTimeUnavailable(null, DATE, "thursday", 720), false);
  assert.equal(isTimeUnavailable([], DATE, "thursday", 720), false);
});

test("isTimeUnavailable handles live DB formats (days_of_week array + edges)", () => {
  // admin recurring format: days_of_week array + booked time window
  const recurring = [
    { type: "recurring", reason: "Afternoon Block", days_of_week: ["monday", "wednesday"], booked_start_time: "12:00", booked_end_time: "17:00" },
  ];
  assert.equal(isTimeUnavailable(recurring, DATE, "wednesday", 720), true); // 12:00
  assert.equal(isTimeUnavailable(recurring, DATE, "wednesday", 1020), false); // 17:00 exactly
  assert.equal(isTimeUnavailable(recurring, DATE, "wednesday", 540), false); // 09:00
  assert.equal(isTimeUnavailable(recurring, DATE, "tuesday", 720), false); // not in array

  // days_of_week all-day (2026-09-13 is a Sunday)
  const recurringAllDay = [{ type: "recurring", days_of_week: ["sunday"], all_day: true }];
  assert.equal(isTimeUnavailable(recurringAllDay, "2026-09-13", "sunday", 360), true);
  assert.equal(isTimeUnavailable(recurringAllDay, "2026-09-14", "monday", 360), false);

  // booked_date alone (no all_day flag) = all-day block
  const bareDate = [{ booked_date: DATE }];
  assert.equal(isTimeUnavailable(bareDate, DATE, "thursday", 720), true);
  assert.equal(isTimeUnavailable(bareDate, "2026-09-02", "thursday", 720), false);

  // range with only a start time = blocked from that time onward
  const rangeOpenEnded = [{ start_date: "2026-09-01", end_date: "2026-09-30", range_start_time: "18:00" }];
  assert.equal(isTimeUnavailable(rangeOpenEnded, "2026-09-10", "thursday", 1110), true);
  assert.equal(isTimeUnavailable(rangeOpenEnded, "2026-09-10", "thursday", 660), false);
});

test("evaluateSlot frees a slot when a same-area instructor is free", () => {
  const res = evaluateSlot(
    INPUT([instructor("i1")], { blocks: [], dates: [DATE] }),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.instructors, ["i1"]);
});

test("evaluateSlot blocks a slot covered by a booked schedule row", () => {
  const res = evaluateSlot(
    INPUT([instructor("i1")], {
      blocks: [{ instructorId: "i1", date: DATE, startMinute: 720, endMinute: 780, status: "booked" }],
    }),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, false);
});

test("evaluateSlot blocks on a live pending_payment hold...", () => {
  const res = evaluateSlot(
    INPUT([instructor("i1")], {
      holdMinutes: 30,
      now: new Date("2026-09-10T12:05:00Z"),
      blocks: [
        {
          instructorId: "i1",
          date: DATE,
          startMinute: 720,
          endMinute: 780,
          status: "pending_payment",
          bookingCreatedAt: "2026-09-10T12:00:00Z",
        },
      ],
    }),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, false);
});

test("...but expired pending_payment holds leave the slot open", () => {
  const res = evaluateSlot(
    INPUT([instructor("i1")], {
      holdMinutes: 30,
      now: new Date("2026-09-10T12:40:00Z"),
      blocks: [
        {
          instructorId: "i1",
          date: DATE,
          startMinute: 720,
          endMinute: 780,
          status: "pending_payment",
          bookingCreatedAt: "2026-09-10T12:00:00Z",
        },
      ],
    }),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, true);
});

test("evaluateSlot respects instructor unavailability", () => {
  const res = evaluateSlot(
    INPUT([
      instructor("i1", {
        unavailability: [{ booked_date: DATE, booked_start_time: "12:00", booked_end_time: "14:00" }],
      }),
    ]),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, false);
});

test("femalePreference picks a female instructor when one covers the slot", () => {
  const res = evaluateSlot(
    INPUT(
      [
        instructor("male", { gender: "male" }),
        instructor("female", { gender: "female" }),
      ],
      { femalePreference: true, femaleMode: "preference" },
    ),
    { date: DATE, start: "12:00" },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.instructors, ["female"]);
  assert.equal(res.femaleCovered, true);
});

test("computeAvailableSlots returns a direct schedule with metadata", () => {
  const result = computeAvailableSlots(
    INPUT([instructor("i1")], { dates: [DATE, "2026-09-11"] }),
  );
  assert.equal(result.schedulingMode, "direct");
  assert.equal(result.femaleInstructorAvailable, false);
  assert.equal(result.dates.length, 2);
  assert.ok(result.dates[0].slots.length > 0);
  assert.deepEqual(result.dates[0].slots[0].instructors, ["i1"]);
  assert.equal(typeof result.dates[0].slots[0].femaleCovered, "boolean");
  assert.equal(result.dates[0].slots[0].start, "06:00");
});

test("computeAvailableSlots returns empty dates when no instructors serve the area", () => {
  const result = computeAvailableSlots(
    INPUT([instructor("far", { areas: ["other"] })], { dates: [DATE] }),
  );
  assert.equal(result.femaleInstructorAvailable, false);
  assert.ok(result.dates[0].slots.length === 0);
});

test("areaEligibleInstructors filters by area match and excludes inactive", () => {
  const eligible = areaEligibleInstructors(
    INPUT([
      instructor("a"),
      instructor("b", { areas: ["other"] }),
      instructor("c", { status: "inactive" }),
    ]),
  );
  assert.deepEqual(eligible.map((i) => i.id), ["a"]);
});

test("areaEligibleInstructors excludes on_break instructors (root cause of Syed mansoor slots)", () => {
  const eligible = areaEligibleInstructors(
    INPUT([
      instructor("active", { status: "active" }),
      instructor("null-status"),
      instructor("on-break", { status: "on_break" }),
      instructor("disabled", { enabled: false }),
      instructor("inactive", { status: "inactive" }),
    ]),
  );
  assert.deepEqual(eligible.map((i) => i.id), ["active", "null-status"]);
});

test("isInstructorActive returns false for on_break and inactive, true otherwise", async () => {
  const { isInstructorActive } = await import("../_shared/availability.ts");
  const mk = (overrides = {}) =>
    instructor("i", { enabled: true, status: "active", ...overrides });
  assert.equal(isInstructorActive(mk()), true);
  assert.equal(isInstructorActive(mk({ enabled: false })), false);
  assert.equal(isInstructorActive(mk({ status: "inactive" })), false);
  assert.equal(isInstructorActive(mk({ status: "on_break" })), false);
});

test("pickBestInstructor prefers area match then distance, then id tiebreak", () => {
  const near = instructor("near", { lat: 1, lng: 1 });
  const far = instructor("far", { lat: 2, lng: 2 });
  const id = pickBestInstructor([far, near], {
    learnerArea: "area-a",
    learner: { lat: 1.001, lng: 1.001 },
  });
  assert.equal(id, "near");
});

test("haversineKm returns plausible distances", () => {
  const same = haversineKm(28.61, 77.2, 28.61, 77.2);
  assert.ok(same < 0.001);
  const delhiToMumbai = haversineKm(28.61, 77.2, 19.07, 72.87);
  assert.ok(delhiToMumbai > 1000 && delhiToMumbai < 1300);
});

test("half-specified blocks seen in production fail closed instead of being ignored", () => {
  const sunday = "2027-01-03", monday = "2027-01-04", date = "2027-03-10";
  const lesson = (entries, d, hhmm) => {
    const instr = instructor("i", { unavailability: entries });
    const start = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
    return isTimeUnavailable(instr.unavailability, d, new Date(`${d}T00:00:00Z`).getUTCDay() === 0 ? "sunday" : new Date(`${d}T00:00:00Z`).getUTCDay() === 1 ? "monday" : "wednesday", start, start + 60);
  };
  // weekday with only an end time: blocked from the start of the day until 12:00
  const untilNoon = [{ day_of_week: "sunday", booked_end_time: "12:00" }];
  assert.equal(lesson(untilNoon, sunday, "06:00"), true);
  assert.equal(lesson(untilNoon, sunday, "11:00"), true, "overlaps the block's last hour");
  assert.equal(lesson(untilNoon, sunday, "12:00"), false, "starts when the block ends");
  assert.equal(lesson(untilNoon, monday, "08:00"), false, "other weekdays unaffected");
  // weekday with only a start time: blocked from then on
  const fromFive = [{ days_of_week: ["monday"], booked_start_time: "17:00" }];
  assert.equal(lesson(fromFive, monday, "16:30"), true);
  assert.equal(lesson(fromFive, monday, "16:00"), false);
  // single date with only an end time
  assert.equal(lesson([{ booked_date: date, booked_end_time: "09:00" }], date, "08:30"), true);
  assert.equal(lesson([{ booked_date: date, booked_end_time: "09:00" }], date, "09:00"), false);
  // a date range with no end date is one day; a range with only an end time starts at midnight
  assert.equal(lesson([{ start_date: date, range_start_time: "10:00", range_end_time: "23:55" }], date, "10:30"), true);
  assert.equal(lesson([{ start_date: date, range_start_time: "10:00", range_end_time: "23:55" }], "2027-03-11", "10:30"), false, "next day is free");
  assert.equal(lesson([{ start_date: date, end_date: date, range_end_time: "06:00" }], date, "05:30"), true);
  assert.equal(lesson([{ start_date: date, end_date: date, range_end_time: "06:00" }], date, "06:00"), false);
  // empty / unplaceable entries stay ignored rather than blocking everything
  assert.equal(lesson([{ id: "x" }, { booked_start_time: "12:02", booked_end_time: "13:07" }], date, "12:00"), false);
});
