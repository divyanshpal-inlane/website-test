// "Change" on one lesson of a held plan: the offer and the swap keep every scheduling rule.
import { test } from "node:test";
import assert from "node:assert/strict";

import { addMonthsIso, isoToOrd, ordToIso } from "../_shared/classScheduler.ts";
import { applyEdit, editCandidates, lastAllowedDate } from "../_shared/learnerPlanEdit.ts";
import { normalizeLearnerPrefs, windowsByDay } from "../_shared/learnerWindows.ts";

const START = "2026-12-07"; // a Monday
const o = isoToOrd(START);
const iso = (n) => ordToIso(o + n);
const L = 60;

// a 4-lesson plan: Mon, Wed, Thu, Sat (9:00 each)
const plan = [0, 2, 3, 5].map((d, i) => ({ lesson: i + 1, date: iso(d), start_time: "09:00", end_time: "10:00" }));

/** the instructor's free class starts (gap-30 grid) every day for 40 days, 9:00-12:00 */
const free = (extra = {}) => {
  const m = new Map();
  for (let d = 0; d < 40; d++) m.set(iso(d), [540, 570, 600, 630, 660, 690, 720]);
  for (const [k, v] of Object.entries(extra)) m.set(k, v);
  return m;
};
const base = (over = {}) => ({
  lessons: plan,
  editLesson: 2,
  free: free(),
  lessonMinutes: L,
  fromDate: START,
  toDate: lastAllowedDate(START, addMonthsIso),
  windows: null,
  ...over,
});

test("candidates: only days without another lesson of the plan (one class a day), never the lesson's own current time", () => {
  const r = editCandidates(base(), 40);
  assert.equal(r.ok, true);
  const dates = new Set(r.value.map((c) => c.date));
  for (const taken of [iso(0), iso(3), iso(5)]) assert.ok(!dates.has(taken), `${taken} already has a lesson`);
  assert.ok(r.value.every((c) => !(c.date === iso(2) && c.start === "09:00")), "its own current slot is not offered again");
  assert.ok(dates.has(iso(2)), "the same day at another time is offered");
  assert.ok(dates.has(iso(1)));
  assert.ok(!dates.has(iso(4)), "moving the middle lesson there would open a long gap");
});

test("candidates stay inside the allowed range: not before the start date, not past two months", () => {
  const r = editCandidates(base({ free: free({ "2026-12-01": [540], [ordToIso(o + 80)]: [540] }), fromDate: START }), 100);
  const dates = r.value.map((c) => c.date);
  assert.ok(dates.every((d) => d >= START && d <= lastAllowedDate(START, addMonthsIso)));
  assert.equal(lastAllowedDate(START, addMonthsIso), "2027-02-06");
});

test("the offer is capped to the dates nearest the current lesson, listed in date order, each time with start and end", () => {
  const r = editCandidates(base({ lessons: [plan[1]] }), 5);
  const dates = [...new Set(r.value.map((c) => c.date))];
  assert.equal(dates.length, 5);
  assert.deepEqual(dates, [...dates].sort());
  assert.ok(dates.every((d) => Math.abs(isoToOrd(d) - (o + 2)) <= 4), "nearest to Wednesday");
  const c = r.value.find((x) => x.start === "10:30");
  assert.equal(c.end, "11:30");
  assert.match(c.day, /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/);
});

test("times inside the learner's windows are marked; the others are still offered (a deliberate change)", () => {
  const prefs = normalizeLearnerPrefs({ startDate: START, slots: [1, 2, 3, 4, 5].map((d) => ({ day: d, timeSlot: "9-12" })) }, "2026-12-01").value;
  const r = editCandidates(base({ windows: windowsByDay(prefs), free: free({ [iso(1)]: [420, 540, 720] }) }), 40);
  const tue = r.value.filter((c) => c.date === iso(1));
  assert.deepEqual(tue.map((c) => [c.start, c.inPreference]), [["07:00", false], ["09:00", true], ["12:00", false]]);
  const sat = editCandidates(base({ editLesson: 4, windows: windowsByDay(prefs) }), 40).value.filter((c) => c.date === iso(5));
  assert.ok(sat.length > 0 && sat.every((c) => c.inPreference === false));
});

test("applying: the picked time replaces the lesson, the rest of the plan is untouched", () => {
  const r = applyEdit(base(), { date: iso(1), start: "10:30" });
  assert.equal(r.ok, true);
  assert.equal(r.value.length, 4);
  assert.deepEqual(r.value.map((l) => [l.date, l.start_time]), [[iso(0), "09:00"], [iso(1), "10:30"], [iso(3), "09:00"], [iso(5), "09:00"]]);
  assert.deepEqual(r.value.map((l) => l.lesson), [1, 2, 3, 4]);
  assert.equal(r.value[1].end_time, "11:30");
});

test("a lesson moved past a later one: the plan is re-ordered and renumbered by date", () => {
  const r = applyEdit(base({ editLesson: 1 }), { date: iso(7), start: "09:00" }); // First Monday -> next Monday
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.map((l) => l.date), [iso(2), iso(3), iso(5), iso(7)]);
  assert.deepEqual(r.value.map((l) => l.lesson), [1, 2, 3, 4]);
});

test("applying refuses what was not offered: a day that already has a lesson, a taken time, a bad lesson number", () => {
  const sameDayAsOther = applyEdit(base(), { date: iso(4), start: "10:00" });
  assert.deepEqual([sameDayAsOther.ok, sameDayAsOther.code], [false, "unavailable"]);
  const gone = applyEdit(base({ free: free({ [iso(3)]: [540] }) }), { date: iso(3), start: "11:00" });
  assert.deepEqual([gone.ok, gone.code], [false, "unavailable"]);
  assert.match(gone.message, /unavailable/i);
  const outside = applyEdit(base(), { date: ordToIso(o + 90), start: "09:00" });
  assert.equal(outside.ok, false);
  const noSuchLesson = applyEdit(base({ editLesson: 9 }), { date: iso(3), start: "10:30" });
  assert.deepEqual([noSuchLesson.ok, noSuchLesson.code], [false, "bad_lesson"]);
  assert.equal(editCandidates(base({ editLesson: 0 })).ok, false);
});

test("the plan is never changed in place: a refused or applied edit leaves the input lessons as they were", () => {
  const snapshot = JSON.stringify(plan);
  applyEdit(base(), { date: iso(3), start: "10:30" });
  applyEdit(base(), { date: iso(4), start: "10:00" });
  assert.equal(JSON.stringify(plan), snapshot);
});

test("the lesson's own other times the same day are allowed (a day with one class stays one class)", () => {
  const r = applyEdit(base(), { date: iso(2), start: "11:00" });
  assert.equal(r.ok, true);
  assert.equal(r.value.filter((l) => l.date === iso(2)).length, 1);
});
