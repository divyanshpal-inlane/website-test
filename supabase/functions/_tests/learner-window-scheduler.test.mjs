// Learner-preference scheduling: start date + comfortable 3-hour windows + two-hour days; one month, then two, else false;
// one instructor; no wasted instructor time; 30-minute buffer.
import { test } from "node:test";
import assert from "node:assert/strict";

import { isoToOrd, ordToIso } from "../_shared/classScheduler.ts";
import {
  BAND_MINUTES,
  dowOfOrd,
  insideWindows,
  normalizeLearnerPrefs,
  summariseLearnerPrefs,
  windowsByDay,
} from "../_shared/learnerWindows.ts";
import {
  DEFAULT_LEARNER_SCHEDULER_CONFIG,
  LearnerWindowScheduler,
  bandIndexOf,
  bandWasteOf,
  capacity,
  dayItems,
  earliestPlan,
  idealUnits,
  optimisePlan,
  rankPlans,
  stageEndOrd,
  startsAfterBlock,
  wasteOf,
} from "../_shared/learnerWindowScheduler.ts";

const TODAY = "2026-12-01";
const MON = "2026-12-07"; // a Monday
const L = 60, B = 30;
const range = (a, b, step = 30) => Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) => a + i * step);
const cell = (day, band) => ({ day, timeSlot: band });
const WEEKDAYS_MORNING = [1, 2, 3, 4, 5].map((d) => cell(d, "6-9"));

// ───────────────────────── the learner's preferences ─────────────────────────

test("preferences are validated like the onboarding form: start date, 7x7 grid, flexible, two-hour days", () => {
  const ok = normalizeLearnerPrefs({ startDate: MON, slots: [cell(1, "6-9"), cell(1, "9-12"), cell(3, "18-21")], twoHourDays: ["Mon", 3] }, TODAY);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.cells, [{ day: 1, band: "6-9" }, { day: 1, band: "9-12" }, { day: 3, band: "18-21" }]);
  assert.deepEqual(ok.value.twoHourDays, [1, 3]);
  const bad = (p, re) => { const r = normalizeLearnerPrefs(p, TODAY); assert.equal(r.ok, false, JSON.stringify(p)); assert.match(r.message, re); };
  bad(null, /start/i);
  bad({ slots: [cell(1, "6-9")] }, /start/i);
  bad({ startDate: "2026-11-30", slots: [cell(1, "6-9")] }, /past/i);
  bad({ startDate: "2026-02-30", slots: [cell(1, "6-9")] }, /start/i);
  bad({ startDate: MON, slots: [] }, /at least one/i);
  bad({ startDate: MON, slots: [cell(9, "6-9")] }, /not valid/i);
  bad({ startDate: MON, slots: [cell(1, "7-8")] }, /not valid/i);
  assert.equal(normalizeLearnerPrefs({ startDate: "2027-09-01", slots: [cell(1, "6-9")] }, TODAY, "2027-02-01").ok, false, "too far ahead");
});

test("flexible (or every cell picked) means any day, any time; no cell list is kept", () => {
  const flex = normalizeLearnerPrefs({ startDate: MON, flexible: true }, TODAY).value;
  assert.deepEqual([flex.flexible, flex.cells.length], [true, 0]);
  const all = [];
  for (let d = 0; d < 7; d++) for (const b of Object.keys(BAND_MINUTES)) all.push(cell(d, b));
  assert.equal(normalizeLearnerPrefs({ startDate: MON, slots: all }, TODAY).value.flexible, true);
  const w = windowsByDay(flex);
  assert.equal(w.size, 7);
  assert.deepEqual(w.get(0), [[360, 1380]], "6 AM to 11 PM, one merged range (5 AM - 6 AM is no longer offered)");
});

test("touching bands merge, so a lesson across two picked bands is comfortable; a gap band is not bridged", () => {
  const p = normalizeLearnerPrefs({ startDate: MON, slots: [cell(1, "6-9"), cell(1, "9-12"), cell(1, "15-18")] }, TODAY).value;
  const w = windowsByDay(p).get(1);
  assert.deepEqual(w, [[360, 720], [900, 1080]]);
  assert.equal(insideWindows(w, 510, 570), true, "8:30-9:30 straddles 6-9 and 9-12");
  assert.equal(insideWindows(w, 690, 750), false, "11:30-12:30 runs into the gap");
  assert.equal(windowsByDay(p).has(2), false, "a day with no band is not comfortable at all");
});

test("a readable summary", () => {
  const p = normalizeLearnerPrefs({ startDate: MON, slots: [cell(1, "6-9"), cell(1, "9-12"), cell(6, "18-21")] }, TODAY).value;
  assert.match(summariseLearnerPrefs(p), /Mon 6 AM - 9 AM, 9 AM - 12 PM; Sat 6 PM - 9 PM/);
});

// ───────────────────────── the one-month and two-month windows ─────────────────────────

test("the stages end one and two calendar months after the start date, minus a day, clamping short months", () => {
  assert.equal(ordToIso(stageEndOrd("2026-12-07", 1)), "2027-01-06");
  assert.equal(ordToIso(stageEndOrd("2026-12-07", 2)), "2027-02-06");
  assert.equal(ordToIso(stageEndOrd("2026-01-31", 1)), "2026-02-27", "Jan 31 + 1 month clamps to Feb 28");
  assert.equal(ordToIso(stageEndOrd("2026-01-31", 2)), "2026-03-30");
  assert.equal(ordToIso(stageEndOrd("2026-12-31", 1)), "2027-01-30");
});

// ───────────────────────── capacity and waste ─────────────────────────

test("capacity: how many lessons still fit with a 30-minute buffer between different bookings", () => {
  assert.equal(capacity(range(360, 660), L, B), 4, "6:00, 7:30, 9:00, 10:30: a lesson + buffer = 90 minutes apart");
  assert.equal(capacity([360], L, B), 1);
  assert.equal(capacity([], L, B), 0);
  assert.equal(idealUnits(1, L, B), 1);
  assert.equal(idealUnits(2, L, B), 2);
  assert.equal(capacity([360, 450], L, B), 2);
  assert.equal(capacity([360, 420], L, B), 1, "only 60 minutes apart: the buffer is missing, so one lesson fits");
});

test("waste: a class that fits an exact packing wastes nothing; one that breaks it strands a lesson", () => {
  const day = range(360, 540);
  assert.equal(capacity(day, L, B), 3);
  assert.equal(wasteOf(day, L, B, 360, 1), 0);
  assert.equal(wasteOf(day, L, B, 450, 1), 0);
  assert.equal(wasteOf(day, L, B, 540, 1), 0);
  assert.equal(wasteOf(day, L, B, 390, 1), 1);
  assert.deepEqual(startsAfterBlock([360, 390, 450, 480, 540], L, B, 450, 510), [360, 540]);
});

// ───────────────────────── one instructor: earliest plan and the exact optimum ─────────────────────────

const days = (startIso, n, starts) => {
  const m = new Map();
  const o = isoToOrd(startIso);
  for (let i = 0; i < n; i++) m.set(o + i, starts);
  return m;
};
const input = (over = {}) => {
  const prefs = normalizeLearnerPrefs({ startDate: MON, slots: WEEKDAYS_MORNING, twoHourDays: [], ...(over.prefs ?? {}) }, TODAY).value;
  return {
    free: over.free ?? days(MON, 70, range(300, 1320)),
    windows: windowsByDay(prefs),
    twoHourDows: new Set(prefs.twoHourDays),
    startOrd: isoToOrd(prefs.startDate),
    endOrd: over.endOrd ?? stageEndOrd(prefs.startDate, 2),
    classCount: over.T ?? 10,
    lesson: L,
    buffer: B,
  };
};

test("classes go on the learner's days, inside their windows, never before the start date, one per day", () => {
  const plan = earliestPlan(input());
  assert.equal(plan.classes.length, 10);
  assert.ok(plan.classes.every((c) => dowOfOrd(c.ord) >= 1 && dowOfOrd(c.ord) <= 5), "weekdays only");
  assert.ok(plan.classes.every((c) => c.startMin >= 360 && c.startMin + L <= 540), "inside 6-9 AM");
  assert.equal(plan.classes[0].ord, isoToOrd(MON));
  assert.equal(new Set(plan.classes.map((c) => c.ord)).size, 10, "one class a day");
  assert.equal(ordToIso(plan.endOrd), "2026-12-18", "two working weeks: the earliest possible finish");
});

test("weekends are skipped when the learner is not comfortable then", () => {
  const plan = earliestPlan(input({ T: 7 }));
  assert.equal(ordToIso(plan.endOrd), "2026-12-15");
  assert.ok(!plan.classes.some((c) => [0, 6].includes(dowOfOrd(c.ord))));
});

test("days the instructor has no room are skipped; a course that does not fit before the end of the stage has no plan", () => {
  const free = days(MON, 70, range(300, 1320));
  free.set(isoToOrd("2026-12-08"), []);
  const plan = earliestPlan(input({ free, T: 3 }));
  assert.deepEqual(plan.classes.map((c) => ordToIso(c.ord)), ["2026-12-07", "2026-12-09", "2026-12-10"]);
  assert.equal(earliestPlan(input({ T: 10, endOrd: isoToOrd(MON) + 6 })), null);
});

test("a lesson must fit inside the window", () => {
  assert.equal(earliestPlan(input({ prefs: { slots: [cell(1, "5-6")] }, T: 1 })).classes[0].startMin, 300);
  assert.equal(earliestPlan(input({ prefs: { slots: [cell(1, "5-6")] }, free: days(MON, 70, [330, 360]), T: 1 })), null, "5:30 would run to 6:30");
});

test("two-hour days: two back-to-back classes that day shorten the course; other days stay one class", () => {
  const nine12 = [1, 2, 3, 4, 5].map((d) => cell(d, "9-12"));
  const withTwo = earliestPlan(input({ prefs: { slots: nine12, twoHourDays: [1, 3] }, T: 10 }));
  const without = earliestPlan(input({ prefs: { slots: nine12, twoHourDays: [] }, T: 10 }));
  assert.ok(withTwo.endOrd < without.endOrd, "doubling up finishes sooner");
  const perDay = new Map();
  for (const c of withTwo.classes) perDay.set(c.ord, [...(perDay.get(c.ord) ?? []), c]);
  for (const [ord, cs] of perDay) {
    const dow = dowOfOrd(ord);
    assert.ok(cs.length <= (dow === 1 || dow === 3 ? 2 : 1), `day ${ordToIso(ord)}`);
    if (cs.length === 2) assert.equal(cs[1].startMin, cs[0].startMin + L, "back to back, no gap inside the learner's own block");
  }
  assert.ok([...perDay.values()].some((cs) => cs.length === 2));
});

test("a two-hour day with room for only one class takes one; the last odd class is a single", () => {
  const one = earliestPlan(input({ free: days(MON, 70, [540]), prefs: { slots: [1, 2, 3, 4, 5].map((d) => cell(d, "9-12")), twoHourDays: [1] }, T: 2 }));
  assert.deepEqual(one.classes.map((c) => c.inBlock), [0, 0]);
  const odd = earliestPlan(input({ prefs: { slots: [1, 2, 3, 4, 5].map((d) => cell(d, "9-12")), twoHourDays: [1, 2, 3, 4, 5] }, T: 3 }));
  assert.deepEqual(odd.classes.map((c) => [ordToIso(c.ord), c.inBlock]), [[MON, 0], [MON, 1], ["2026-12-08", 0]]);
});

test("instructor time is not wasted: each class snaps to a perfect packing and keeps the same time every day", () => {
  const prefs = { slots: [1, 2, 3, 4, 5].flatMap((d) => [cell(d, "6-9"), cell(d, "9-12")]) };
  const plan = earliestPlan(input({ prefs, free: days(MON, 70, range(360, 660)), T: 5 }));
  assert.equal(plan.waste, 0);
  assert.equal(new Set(plan.classes.map((c) => c.startMin)).size, 1, "the same time every day (consistent for the learner)");
});

test("the plan uses the slot next to an existing class, not the middle of a free block", () => {
  const free = days(MON, 70, [360, 390, 420, 450, 660, 690, 720]); // a class already sits 9:00-10:00, 30 min buffer each side
  const prefs = { slots: [1, 2, 3, 4, 5].flatMap((d) => [cell(d, "6-9"), cell(d, "9-12")]) };
  const plan = earliestPlan(input({ prefs, free, T: 3 }));
  assert.equal(plan.waste, 0);
  assert.ok(plan.classes.every((c) => [360, 450, 660].includes(c.startMin)), JSON.stringify(plan.classes.map((c) => c.startMin)));
});

test("band-aware waste: a class that breaks the band packing wastes slots, an aligned one wastes none", () => {
  const day = range(360, 1140); // 6:00 - 19:00, every half hour
  assert.equal(bandIndexOf(360, L), 1, "6:00 lies inside the 6-9 band");
  assert.equal(bandIndexOf(510, L), -1, "8:30-9:30 straddles two bands: inside none");
  assert.equal(bandIndexOf(540, L), 2);
  assert.equal(bandWasteOf(day, L, B, 360, 1), 0, "6:00 is aligned");
  assert.equal(bandWasteOf(day, L, B, 450, 1), 0, "7:30 is aligned (the second slot of 6-9)");
  assert.equal(bandWasteOf(day, L, B, 420, 1), 1, "7:00 destroys both 6-9 slots for one class");
  assert.equal(bandWasteOf(day, L, B, 480, 1), 0, "8:00 still leaves 6:00 for another class");
  assert.equal(bandWasteOf(day, L, B, 360, 2), 0, "two back-to-back classes from the band start waste nothing");
});

// brute force: every way to pick days, block sizes and start times, for small instances
function brute(p) {
  const items = dayItems(p);
  const best = { end: Infinity, plans: [] };
  const all = [];
  const rec = (i, remaining, waste, end, chosen) => {
    if (remaining === 0) { all.push({ waste, end, chosen: [...chosen] }); return; }
    if (i >= items.length) return;
    rec(i + 1, remaining, waste, end, chosen); // skip the day
    const item = items[i];
    const dow = dowOfOrd(item.ord);
    const ranges = p.windows.get(dow);
    const set = new Set(item.free);
    for (const k of p.twoHourDows.has(dow) ? [1, 2] : [1]) {
      if (k > remaining) continue;
      for (const s of item.free) {
        let ok = true;
        for (let j = 0; j < k; j++) if (!set.has(s + j * p.lesson) || !insideWindows(ranges, s + j * p.lesson, s + (j + 1) * p.lesson)) ok = false;
        if (!ok) continue;
        chosen.push([item.ord, k, s]);
        rec(i + 1, remaining - k, waste + bandWasteOf(item.free, p.lesson, p.buffer, s, k), item.ord, chosen);
        chosen.pop();
      }
    }
  };
  rec(0, p.classCount, 0, -1, []);
  return all;
}

test("the plans are optimal: earliest finish and least waste match an exhaustive search on 400 small calendars", () => {
  let seed = 987654;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = (n) => Math.floor(rnd() * n);
  let checked = 0;
  for (let t = 0; t < 400; t++) {
    const free = new Map();
    const nDays = 4 + pick(5);
    for (let d = 0; d < nDays; d++) free.set(isoToOrd(MON) + d, range(360, 660).filter(() => rnd() < 0.6));
    const slots = [];
    for (let d = 0; d < 7; d++) for (const b of ["6-9", "9-12"]) if (rnd() < 0.7) slots.push(cell(d, b));
    if (slots.length === 0) slots.push(cell(1, "6-9"));
    const prefs = normalizeLearnerPrefs({ startDate: MON, slots, twoHourDays: [0, 1, 2, 3, 4, 5, 6].filter(() => rnd() < 0.4) }, TODAY).value;
    const p = {
      free, windows: windowsByDay(prefs), twoHourDows: new Set(prefs.twoHourDays), startOrd: isoToOrd(MON), endOrd: isoToOrd(MON) + nDays + 1,
      classCount: 1 + pick(4), lesson: L, buffer: B,
    };
    const all = brute(p);
    const early = earliestPlan(p);
    if (all.length === 0) { assert.equal(early, null, "no plan exists, so none is returned"); continue; }
    checked++;
    const minEnd = Math.min(...all.map((a) => a.end));
    assert.equal(early.endOrd, minEnd, "the greedy plan finishes as early as any plan can");
    const tol = pick(3);
    const limit = minEnd + tol;
    const opt = optimisePlan(p, limit, early.endOrd);
    const within = all.filter((a) => a.end <= limit);
    const minWaste = Math.min(...within.map((a) => a.waste));
    assert.equal(opt.waste, minWaste, "least waste among every plan finishing inside the tolerance");
    assert.ok(opt.endOrd <= limit, "never later than the tolerance");
    assert.equal(opt.classes.length, p.classCount);
  }
  assert.ok(checked > 150, `only ${checked} of 400 had a plan`);
});

// ───────────────────────── choosing the instructor ─────────────────────────

test("efficiency beats an untouched calendar: the instructor whose days already have classes is filled first", () => {
  const prefs = { slots: [1, 2, 3, 4, 5].flatMap((d) => [cell(d, "6-9"), cell(d, "9-12"), cell(d, "12-15")]) };
  const full = range(360, 840);
  const empty = days(MON, 70, full);
  const busy = days(MON, 70, full);
  for (let i = 0; i < 7; i++) busy.set(isoToOrd(MON) + i, range(360, 450).concat(range(660, 840)));
  const a = earliestPlan(input({ prefs, free: empty, T: 4 }));
  const b = earliestPlan(input({ prefs, free: busy, T: 4 }));
  assert.equal(a.endOrd, b.endOrd);
  assert.equal(a.waste, 0);
  assert.equal(b.waste, 0);
  assert.ok(b.opened < a.opened, "A would open four untouched days, B none");
  assert.equal(rankPlans(new Map([["A-empty", a], ["B-busy", b]]), 2)[0], "B-busy");
});

test("less waste wins within the date tolerance; outside it, the earlier finish wins; ties are deterministic", () => {
  const mk = (earliestEnd, endOrd, waste, opened = 0) => ({ classes: [{ ord: 0, startMin: 360, inBlock: 0 }], earliestEnd, earliestFirst: 0, endOrd, waste, opened });
  const plans = new Map([["fast", mk(100, 100, 5)], ["tidy", mk(101, 101, 0)], ["late", mk(110, 110, 0)]]);
  assert.deepEqual(rankPlans(plans, 2), ["tidy", "fast", "late"]);
  assert.deepEqual(rankPlans(plans, 0), ["fast", "tidy", "late"]);
  assert.deepEqual(rankPlans(new Map(), 2), []);
  const tied = new Map([["b", mk(100, 100, 1)], ["a", mk(100, 100, 1)]]);
  assert.deepEqual(rankPlans(tied, 2), rankPlans(tied, 2), "the same learner always gets the same order");
  assert.deepEqual(rankPlans(tied, 2).slice().sort(), ["a", "b"]);
  // an instructor that can only START much later is not "equally good" even if it finishes on time
  const lateStart = new Map([["soon", { ...mk(100, 100, 5), earliestFirst: 0 }], ["later", { ...mk(100, 100, 0), earliestFirst: 9 }]]);
  assert.deepEqual(rankPlans(lateStart, 2, "x", 2), ["soon", "later"]);
});

// ───────────────────────── the scheduler with holds ─────────────────────────

function repoOf({ instructors, taken = new Set(), assigned = null, failHoldsFor = null }) {
  const calls = { holds: [], released: 0, reads: [] };
  const repo = {
    async instructorsFor() { return Object.keys(instructors); },
    async freeSlots(ids, startIso, endIso) {
      calls.reads.push([startIso, endIso]);
      const out = {};
      for (const id of ids) {
        out[id] = [];
        for (let o = isoToOrd(startIso); o <= isoToOrd(endIso); o++) {
          for (const s of instructors[id](o)) {
            const slotId = `${id}|${ordToIso(o)}|${s}`;
            if (!taken.has(slotId)) out[id].push({ slotId, instructorId: id, day: ordToIso(o), startMin: s, endMin: s + L });
          }
        }
      }
      return out;
    },
    async activeAssignment() { return assigned; },
    async releaseCustomerHolds() { calls.released++; },
    async placeHolds(req) {
      calls.holds.push(req.slotIds);
      const lost = req.slotIds.filter((id) => taken.has(id) || (failHoldsFor && failHoldsFor(id)));
      if (lost.length) { for (const id of lost) taken.add(id); return { ok: false, lostSlotIds: lost }; }
      req.slotIds.forEach((id) => taken.add(id));
      return { ok: true, holdId: `hold-${calls.holds.length}`, expiresAt: "2026-12-01T10:00:00Z" };
    },
    async confirmHold() { return true; },
    async releaseHold() {},
  };
  return { repo, calls, taken };
}
const prefsOf = (over = {}) => normalizeLearnerPrefs({ startDate: MON, slots: WEEKDAYS_MORNING, ...over }, TODAY).value;
const always = (starts) => () => starts;
const mondays = (starts) => (o) => (dowOfOrd(o) === 1 ? starts : []);
const cfg = (over = {}) => ({ ...DEFAULT_LEARNER_SCHEDULER_CONFIG, classCount: 5, retryJitterMs: 0, ...over });
const req = (p) => ({ customerId: "c1", courseId: "k1", geo: null, prefs: p ?? prefsOf(), requestId: "r1" });
const MON_ONLY = prefsOf({ slots: [cell(1, "6-9")] });

test("end to end: one instructor, exactly the course length, held once, inside the learner's windows, in the first month", async () => {
  const { repo, calls } = repoOf({ instructors: { a: always(range(300, 1320)), b: always(range(300, 1320)) } });
  const out = await new LearnerWindowScheduler(repo, cfg()).propose(req());
  assert.equal(out.ok, true);
  assert.equal(out.classes.length, 5);
  assert.equal(new Set(out.classes.map((c) => c.slot.instructorId)).size, 1, "ONE instructor for the whole course");
  assert.ok(out.classes.every((c) => c.rank === 1 && !c.breached && c.monthOffset === 0));
  assert.equal(calls.holds.length, 1);
  assert.equal(calls.released, 1);
  assert.ok(["a", "b"].includes(out.instructorId), "two equally good instructors: either");
  assert.equal(out.stage, "within-1-month");
  assert.equal(out.efficiency.stageMonths, 1);
  assert.equal(calls.reads.length, 1, "one batched read, and only the first month (month two is read only if needed)");
  assert.deepEqual(calls.reads[0], [MON, "2027-01-06"], "month one only");
});

test("if the whole course cannot be done in one month it is done in two; the plan says so", async () => {
  // only Mondays: Dec 7, 14, 21, 28 and Jan 4 are five Mondays in month one; six needs month two
  const { repo } = repoOf({ instructors: { a: mondays([360]) } });
  const one = await new LearnerWindowScheduler(repo, cfg({ classCount: 5 })).propose(req(MON_ONLY));
  assert.equal(one.stage, "within-1-month");
  const { repo: repo2 } = repoOf({ instructors: { a: mondays([360]) } });
  const two = await new LearnerWindowScheduler(repo2, cfg({ classCount: 6 })).propose(req(MON_ONLY));
  assert.equal(two.ok, true);
  assert.equal(two.stage, "within-2-months");
  assert.equal(two.efficiency.stageMonths, 2);
  assert.deepEqual(two.classes.map((c) => c.slot.day), ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"]);
  assert.equal(two.classes.filter((c) => c.monthOffset === 1).length, 1);
  assert.equal(two.nextMonthCount, 1);
});

test("the two-month limit is exact: nine Mondays fit, a tenth does not, and nothing is ever placed beyond it", async () => {
  // Mondays from Dec 7 to Feb 1 are 9 (the second month ends Feb 6)
  const nine = await new LearnerWindowScheduler(repoOf({ instructors: { a: mondays([360]) } }).repo, cfg({ classCount: 9 })).propose(req(MON_ONLY));
  assert.equal(nine.ok, true);
  assert.equal(nine.classes.at(-1).slot.day, "2027-02-01");
  const { repo, calls } = repoOf({ instructors: { a: mondays([360]) } });
  const ten = await new LearnerWindowScheduler(repo, cfg({ classCount: 10 })).propose(req(MON_ONLY));
  assert.equal(ten.ok, false, "false: it cannot be made inside two months");
  assert.equal(ten.reason, "INSUFFICIENT_SLOTS");
  assert.equal(ten.detail.bestDaysInYourWindowsMonth1, 5);
  assert.equal(ten.detail.bestDaysInYourWindowsMonth2, 9);
  assert.equal(calls.holds.length, 0, "a false answer holds nothing");
  assert.match(ten.userMessage, /two months/);
});

test("false answers: no instructor, no availability, windows that never meet the instructor, already assigned, bad input", async () => {
  let r = await new LearnerWindowScheduler(repoOf({ instructors: {} }).repo, cfg()).propose(req());
  assert.deepEqual([r.ok, r.reason], [false, "NO_INSTRUCTOR"]);
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: () => [] } }).repo, cfg()).propose(req());
  assert.deepEqual([r.ok, r.reason], [false, "NO_AVAILABILITY"]);
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: always(range(1080, 1200)) } }).repo, cfg()).propose(req());
  assert.equal(r.reason, "INSUFFICIENT_SLOTS");
  assert.equal(r.detail.bestDaysInYourWindowsMonth2, 0);
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: always([360]) }, assigned: "zz" }).repo, cfg()).propose(req());
  assert.equal(r.reason, "ALREADY_ASSIGNED");
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: always([360]) } }).repo, cfg()).propose({ ...req(), prefs: { ...prefsOf(), startDate: "nope" } });
  assert.equal(r.reason, "INVALID_REQUEST");
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: always([360]) } }).repo, cfg()).propose({ ...req(), prefs: { ...prefsOf(), flexible: false, cells: [] } });
  assert.equal(r.reason, "INVALID_REQUEST");
  r = await new LearnerWindowScheduler(repoOf({ instructors: { a: always([360]) } }).repo, cfg()).propose({ ...req(), customerId: "" });
  assert.equal(r.reason, "INVALID_REQUEST");
});

test("never a partial course: two instructors that each have only half the days do NOT get combined", async () => {
  // a is free on even days, b on odd days; each alone has ~half the weekdays: 10 classes in two months is possible per
  // instructor, but T=40 is not for either and must be false rather than mixing the two
  const { repo } = repoOf({ instructors: { a: (o) => (o % 2 === 0 ? [360] : []), b: (o) => (o % 2 === 1 ? [360] : []) } });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 40 })).propose(req(prefsOf({ flexible: true, slots: [] })));
  assert.equal(out.ok, false);
  const ok = await new LearnerWindowScheduler(repoOf({ instructors: { a: (o) => (o % 2 === 0 ? [360] : []), b: (o) => (o % 2 === 1 ? [360] : []) } }).repo, cfg({ classCount: 20 })).propose(req(prefsOf({ flexible: true, slots: [] })));
  assert.equal(ok.ok, true);
  assert.equal(new Set(ok.classes.map((c) => c.slot.instructorId)).size, 1, "one instructor for all 20");
});

test("a hold lost to someone else re-plans around the lost slots", async () => {
  // every slot of the first day is lost on BOTH instructors, whichever is tried first and whichever start is chosen
  const isLost = (id) => id.includes(`|${MON}|`);
  const lost = { has: isLost };
  const { repo, calls } = repoOf({ instructors: { a: always(range(360, 480)), b: always(range(360, 480)) }, failHoldsFor: isLost });
  const out = await new LearnerWindowScheduler(repo, cfg()).propose(req());
  assert.equal(out.ok, true);
  assert.ok(calls.holds.length >= 2);
  assert.ok(!out.classes.some((c) => lost.has(c.slot.slotId)));
});

test("slots lost in month one push the plan into month two (the stage is re-evaluated after contention)", async () => {
  // exactly five Mondays in month one; the first is taken just before the hold, so month one is impossible
  const { repo } = repoOf({ instructors: { a: mondays([360]) }, failHoldsFor: (id) => id === `a|${MON}|360` });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 5 })).propose(req(MON_ONLY));
  assert.equal(out.ok, true);
  assert.equal(out.stage, "within-2-months");
  assert.deepEqual(out.classes.map((c) => c.slot.day), ["2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"]);
});

test("when holds keep failing the result is CONTENTION (retryable), never a half plan", async () => {
  const { repo } = repoOf({ instructors: { a: always(range(360, 480)) }, failHoldsFor: () => true });
  const out = await new LearnerWindowScheduler(repo, cfg({ maxHoldRetries: 2 })).propose(req());
  assert.deepEqual([out.ok, out.reason, out.retryable], [false, "CONTENTION", true]);
});

test("two instructors, one cannot finish in the month: the one that can is chosen (stage one beats a better stage-two plan)", async () => {
  const { repo } = repoOf({ instructors: { a: (o) => (o % 2 === 0 ? [360] : []), b: always([360, 390]) } });
  const out = await new LearnerWindowScheduler(repo, cfg()).propose(req());
  assert.equal(out.instructorId, "b");
});

test("the date given up for efficiency is bounded: the course never ends later than the best finish plus the tolerance", async () => {
  // Both finish on weekdays; b has an existing class pattern making a 7:30 start perfect packing. Any chosen plan must
  // end within 2 days of the earliest finish any instructor could manage.
  const { repo } = repoOf({ instructors: { a: always(range(360, 540)), b: (o) => (o % 7 === 0 ? [] : range(360, 540)) } });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 8 })).propose(req());
  assert.equal(out.ok, true);
  const earliest = earliestPlan(input({ T: 8, free: days(MON, 70, range(360, 540)) }));
  assert.ok(isoToOrd(out.efficiency.endDate) <= earliest.endOrd + 2);
});

// A Monday where the only two-hour block (6:30-8:30) breaks the instructor's packing (waste 1), while a single class does not.
const AWKWARD_MONDAY = [330, 390, 420, 450, 510, 570, 600, 630, 720, 750, 810, 840];
const awkward = (o) => (o === isoToOrd(MON) ? AWKWARD_MONDAY : range(300, 1320));
const TWO_HOUR_MON = prefsOf({ slots: WEEKDAYS_MORNING, twoHourDays: [1] });

test("a two-hour block that would strand instructor time loses to two single classes one day later, inside the tolerance", async () => {
  const { repo } = repoOf({ instructors: { a: awkward } });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 2, completionToleranceDays: 2 })).propose(req(TWO_HOUR_MON));
  assert.equal(out.ok, true);
  assert.deepEqual(out.classes.map((c) => c.slot.day), ["2026-12-07", "2026-12-08"], "Monday + Tuesday, not the Monday pair");
  assert.equal(out.efficiency.waste, 0);
  assert.equal(out.efficiency.classesPerDayMax, 1);
});

test("one class a day, always: two-hour days sent by an old client are ignored", async () => {
  const { repo } = repoOf({ instructors: { a: always(range(300, 1320)) } });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 6 })).propose(req(prefsOf({ slots: WEEKDAYS_MORNING, twoHourDays: [0, 1, 2, 3, 4, 5, 6] })));
  assert.equal(out.ok, true);
  assert.equal(new Set(out.classes.map((c) => c.slot.day)).size, 6, "six classes on six different days");
  assert.equal(out.efficiency.classesPerDayMax, 1);
});

test("across instructors the plan with the least waste wins inside the tolerance, the earliest finish outside it", async () => {
  const { repo } = repoOf({ instructors: { a: awkward, b: always(range(300, 1320)) } });
  const out = await new LearnerWindowScheduler(repo, cfg({ classCount: 2, completionToleranceDays: 2 })).propose(req(TWO_HOUR_MON));
  assert.equal(out.efficiency.waste, 0);
  assert.equal(new Set(out.classes.map((c) => c.slot.instructorId)).size, 1);
});

// ───────────────────────── randomised invariants ─────────────────────────

test("invariants hold for 400 random calendars and preferences: H1-H7", async () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = (n) => Math.floor(rnd() * n);
  let planned = 0, month2 = 0;
  for (let t = 0; t < 400; t++) {
    const cells = [];
    for (let d = 0; d < 7; d++) for (const b of Object.keys(BAND_MINUTES)) if (rnd() < 0.4) cells.push(cell(d, b));
    if (cells.length === 0) cells.push(cell(1, "9-12"));
    const prefs = normalizeLearnerPrefs({ startDate: MON, slots: cells, twoHourDays: [0, 1, 2, 3, 4, 5, 6].filter(() => rnd() < 0.3) }, TODAY).value;
    const calendars = {};
    for (const id of ["a", "b", "c"]) {
      const perDay = new Map();
      const density = rnd() < 0.5 ? 0.01 + rnd() * 0.03 : 0.1 + rnd() * 0.6;
      for (let o = isoToOrd(MON); o < isoToOrd(MON) + 90; o++) perDay.set(o, range(300, 1320).filter(() => rnd() < density));
      calendars[id] = (o) => perDay.get(o) ?? [];
    }
    const T = 2 + pick(14);
    const { repo, calls } = repoOf({ instructors: calendars });
    const out = await new LearnerWindowScheduler(repo, cfg({ classCount: T })).propose(req(prefs));
    if (!out.ok) {
      assert.ok(["INSUFFICIENT_SLOTS", "NO_AVAILABILITY"].includes(out.reason), out.reason);
      assert.equal(calls.holds.length, 0, "a false answer holds nothing");
      continue;
    }
    planned++;
    const w = windowsByDay(prefs);
    const end1 = stageEndOrd(MON, 1), end2 = stageEndOrd(MON, 2);
    assert.equal(out.classes.length, T, "H1: exactly the course length");
    assert.equal(new Set(out.classes.map((c) => c.slot.instructorId)).size, 1, "H2: one instructor");
    assert.equal(new Set(out.classes.map((c) => c.slot.slotId)).size, T, "no slot twice");
    const byDay = new Map();
    let last = 0;
    for (const c of out.classes) {
      const ord = isoToOrd(c.slot.day);
      last = Math.max(last, ord);
      assert.ok(ord >= isoToOrd(MON), "H4: never before the start date");
      assert.ok(ord <= end2, "H7: never beyond two months");
      assert.ok(insideWindows(w.get(dowOfOrd(ord)), c.slot.startMin, c.slot.endMin), "H3: inside the learner's windows");
      byDay.set(ord, [...(byDay.get(ord) ?? []), c.slot.startMin].sort((x, y) => x - y));
    }
    for (const [ord, starts] of byDay) {
      assert.equal(starts.length, 1, "H5: ONE class a day, even when two-hour days were sent");
    }
    if (last > end1) { month2++; assert.equal(out.stage, "within-2-months"); } else assert.equal(out.stage, "within-1-month");
    if (out.stage === "within-2-months") {
      // stage 2 is only used when NO instructor could do it in one month
      const oneMonth = earliestPlanOf(calendars, prefs, T, end1);
      assert.equal(oneMonth, null, "month two used although month one was possible");
    }
  }
  assert.ok(planned > 60, `only ${planned} of 400 planned`);
  assert.ok(month2 > 3, `only ${month2} plans reached month two`);

  function earliestPlanOf(calendars, prefs, T, endOrd) {
    for (const id of Object.keys(calendars)) {
      const free = new Map();
      for (let o = isoToOrd(MON); o <= endOrd; o++) free.set(o, calendars[id](o));
      const p = earliestPlan({ free, windows: windowsByDay(prefs), twoHourDows: new Set(prefs.twoHourDays), startOrd: isoToOrd(MON), endOrd, classCount: T, lesson: L, buffer: B });
      if (p) return p;
    }
    return null;
  }
});

test("the start date is kept: efficiency may move the first class by the start tolerance and no further", () => {
  // Three candidate days. The first is the learner's best start but wastes instructor time (3); the later ones waste none.
  const o = isoToOrd(MON);
  const day = (ord, waste) => ({ ord, free: [360], options: [{ k: 1, waste, starts: [360] }] });
  const items = [day(o, 3), day(o + 1, 0), day(o + 5, 0)];
  const p = { free: new Map(), windows: new Map(), twoHourDows: new Set(), startOrd: o, endOrd: o + 10, classCount: 1, lesson: L, buffer: B };
  const first = (maxFirst) => optimisePlan(p, o + 10, { end: o, first: o }, items, maxFirst).classes[0].ord - o;
  assert.equal(first(o), 0, "no tolerance: the learner's own day, even at a cost");
  assert.equal(first(o + 1), 1, "one day of tolerance: the next day, which wastes nothing");
  assert.equal(first(o + 2), 1, "a wider tolerance does not skip past the best day");
  assert.equal(first(Infinity), 1);
  // a day beyond the tolerance is never used to save waste
  const far = [day(o, 3), day(o + 5, 0)];
  assert.equal(optimisePlan(p, o + 10, { end: o, first: o }, far, o + 2).classes[0].ord - o, 0, "the zero-waste day is 5 days late: not taken");
});

test("equally good start times are spread between learners, stable for one learner, and a learner keeps one time of day", () => {
  const o = isoToOrd(MON);
  const day = (ord, starts) => ({ ord, free: starts, options: [{ k: 1, waste: 0, starts }] });
  const base = { free: new Map(), windows: new Map(), twoHourDows: new Set(), startOrd: o, endOrd: o + 10, classCount: 1, lesson: L, buffer: B };
  const pick = (salt) => optimisePlan({ ...base, salt }, o + 10, { end: o, first: o }, [day(o, [360, 450])]).classes[0].startMin;
  const picks = ["A", "B", "C", "D", "E", "F", "G", "H"].map(pick);
  assert.ok(new Set(picks).size === 2, `both equally good starts are used across learners: ${picks}`);
  assert.deepEqual(["A", "B", "C"].map(pick), ["A", "B", "C"].map(pick), "the same learner always gets the same answer");
  // two days: the first day only has 7:30, the second has 6:00 and 7:30: this learner keeps 7:30 (a consistent time of day)
  const two = [day(o, [450]), day(o + 1, [360, 450])];
  for (const salt of ["A", "B", "C", "D", "E", "F"]) {
    const plan = optimisePlan({ ...base, classCount: 2, salt }, o + 10, { end: o + 1, first: o }, two);
    assert.deepEqual(plan.classes.map((c) => c.startMin), [450, 450], salt);
  }
  // two starts equally near the learner's usual time: they too are shared out
  const equal = [day(o, [450]), day(o + 1, [390, 510])];
  const second = ["A", "B", "C", "D", "E", "F", "G", "H"].map((salt) => optimisePlan({ ...base, classCount: 2, salt }, o + 10, { end: o + 1, first: o }, equal).classes[1].startMin);
  assert.deepEqual([...new Set(second)].sort(), [390, 510], `both equally near times are used: ${second}`);
});

test("flexible never includes 5 AM - 6 AM; an explicit 5-6 cell from an older browser still parses", async () => {
  const { normalizeLearnerPrefs, windowsByDay, OFFERED_BANDS } = await import("../_shared/learnerWindows.ts");
  assert.ok(!OFFERED_BANDS.includes("5-6"));
  const p = normalizeLearnerPrefs({ startDate: "2026-12-20", flexible: true }, "2026-12-01", "2027-03-01");
  assert.equal(p.ok, true);
  const monday = windowsByDay(p.value).get(1);
  assert.equal(monday[0][0], 360, "starts at 6 AM, not 5");
  const every = [];
  for (let d = 0; d < 7; d++) for (const b of ["6-9", "9-12", "12-15", "15-18", "18-21", "21-23"]) every.push({ day: d, timeSlot: b });
  const q = normalizeLearnerPrefs({ startDate: "2026-12-20", flexible: false, slots: every }, "2026-12-01", "2027-03-01");
  assert.equal(q.value.flexible, true, "every offered cell = flexible");
  assert.equal(normalizeLearnerPrefs({ startDate: "2026-12-20", flexible: false, slots: [{ day: 1, timeSlot: "5-6" }] }, "2026-12-01", "2027-03-01").ok, true);
});
