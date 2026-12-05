// The adapter between the funnel's availability/hold data and the class scheduler.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bandsFromPreferredStarts,
  createFunnelRepo,
  decodeSlotId,
  encodeSlotId,
  proposalToPlan,
  schedulePlan,
} from "../_shared/classSchedulerAdapter.ts";
import { ordToIso, isoToOrd } from "../_shared/classScheduler.ts";

const D0 = "2026-12-01";
const day = (off) => ordToIso(isoToOrd(D0) + off);
const H = (h) => h * 60;

/** deps whose free grid is `grid[instructor][date] = [startMinutes]`. */
function makeDeps(grid, over = {}) {
  const calls = { holds: [], released: 0 };
  const deps = {
    instructorIds: Object.keys(grid),
    freeStarts: (id, date) => grid[id]?.[date] ?? [],
    windowFrom: D0,
    windowTo: day(59),
    slotDurationMinutes: 60,
    assignedInstructor: async () => null,
    releaseOwnHolds: async () => {
      calls.released += 1;
    },
    placeHold: async (instructorId, lessons) => {
      calls.holds.push({ instructorId, lessons });
      return { ok: true, hold: { holdGroup: "hg-1", expiresAt: "2026-12-01T00:15:00.000Z", holdMinutes: 15 } };
    },
    ...over,
  };
  return { deps, calls };
}

const everyDay = (n, starts) => Object.fromEntries([...Array(n).keys()].map((i) => [day(i), starts]));

test("slot ids round-trip and reject malformed ids", () => {
  const id = encodeSlotId("abc-123", "2026-12-04", H(10));
  assert.equal(id, "abc-123|2026-12-04|10:00");
  assert.deepEqual(decodeSlotId(id), { instructorId: "abc-123", date: "2026-12-04", startMinute: 600 });
  assert.equal(decodeSlotId("nope"), null);
  assert.equal(decodeSlotId("a|2026-12-04|25:00"), null);
  assert.equal(decodeSlotId("|2026-12-04|10:00"), null);
});

test("bands are exactly one slot long (full containment = the slot that starts at that time)", () => {
  assert.deepEqual(bandsFromPreferredStarts([H(10), H(16)], 60), [
    { startMin: 600, endMin: 660 },
    { startMin: 960, endMin: 1020 },
  ]);
});

test("a held plan comes back as a full, ordered plan on one instructor", async () => {
  const { deps, calls } = makeDeps({ I1: everyDay(15, [H(10)]) });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, true);
  assert.equal(out.plan.instructorId, "I1");
  assert.equal(out.plan.stage, "cur-strict");
  assert.equal(out.plan.lessons.length, 10);
  assert.deepEqual(out.plan.lessons.map((l) => l.lesson), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(out.plan.lessons[0].date, D0);
  assert.equal(out.plan.lessons[0].start_time, "10:00");
  assert.equal(out.plan.lessons[0].end_time, "11:00");
  assert.equal(out.plan.lessons[0].day, "tuesday"); // 2026-12-01 is a Tuesday
  assert.equal(calls.holds.length, 1);
  assert.equal(out.hold.holdGroup, "hg-1");
  assert.equal(calls.released, 1); // own holds released before proposing
});

test("one preferred time is enough; a slot that does not match it is a fallback", async () => {
  // 10:00 is preferred; days 6-9 only have 11:00, which is NOT preferred.
  const grid = {};
  for (let i = 0; i < 6; i++) grid[day(i)] = [H(10)];
  for (let i = 6; i < 10; i++) grid[day(i)] = [H(11)];
  const { deps } = makeDeps({ I1: grid });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, true);
  assert.equal(out.plan.stage, "cur-breach");
  assert.equal(out.plan.breachCount, 4);
  assert.equal(out.plan.classes.filter((c) => c.rank === 1).length, 6);
});

test("three preferred times rank 1, 2, 3 in the order given", async () => {
  const grid = {};
  [H(9), H(10), H(11)].forEach((h, k) => {
    for (let i = k * 4; i < k * 4 + 4; i++) grid[day(i)] = [h];
  });
  const { deps } = makeDeps({ I1: grid });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10), H(11), H(9)], totalLessons: 12, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, true);
  const ranks = out.plan.classes.map((c) => c.rank);
  assert.equal(ranks.filter((r) => r === 1).length, 4); // 10:00 is P1
  assert.equal(ranks.filter((r) => r === 2).length, 4); // 11:00 is P2
  assert.equal(ranks.filter((r) => r === 3).length, 4); // 09:00 is P3
});

test("nothing outside the bookable window is ever offered", async () => {
  // Free slots exist on paper for 60 days, but the window is only 10 days.
  const { deps } = makeDeps({ I1: everyDay(60, [H(10)]) }, { windowTo: day(9) });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 12, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "INSUFFICIENT_SLOTS");
});

test("freeSlots clamps to the window on both ends", async () => {
  const { deps } = makeDeps({ I1: everyDay(20, [H(10)]) }, { windowFrom: day(2), windowTo: day(5) });
  const { repo } = createFunnelRepo(deps);
  const got = await repo.freeSlots(["I1"], D0, day(30));
  assert.deepEqual(got.I1.map((s) => s.day), [day(2), day(3), day(4), day(5)]);
  const none = await repo.freeSlots(["I1"], day(20), day(30));
  assert.deepEqual(none.I1, []);
});

test("an already-assigned customer is refused with ALREADY_ASSIGNED and nothing is held", async () => {
  const { deps, calls } = makeDeps({ I1: everyDay(15, [H(10)]) }, { assignedInstructor: async () => "I9" });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "ALREADY_ASSIGNED");
  assert.equal(calls.holds.length, 0);
});

test("a refused hold: lost slots are found with stillFree and the plan avoids them", async () => {
  let first = true;
  const lostId = encodeSlotId("I1", day(2), H(10));
  const { deps, calls } = makeDeps({ I1: everyDay(15, [H(10)]) }, {
    placeHold: async (instructorId, lessons) => {
      calls.holds.push({ instructorId, lessons });
      if (first) {
        first = false;
        return { ok: false, message: "slot_conflict" };
      }
      return { ok: true, hold: { holdGroup: "hg-2", expiresAt: "2026-12-01T00:15:00.000Z", holdMinutes: 15 } };
    },
    stillFree: async (ids) => new Set(ids.filter((id) => id !== lostId)),
  });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, true);
  assert.equal(calls.holds.length, 2);
  assert.ok(calls.holds[0].lessons.some((l) => l.date === day(2)));
  assert.ok(!calls.holds[1].lessons.some((l) => l.date === day(2)), "second attempt must avoid the lost day");
  assert.equal(out.plan.stage, "cur-strict");
});

test("a hold that keeps failing ends in CONTENTION (retryable) and leaves nothing held", async () => {
  const { deps } = makeDeps({ I1: everyDay(15, [H(10)]) }, {
    placeHold: async () => ({ ok: false, message: "slot_conflict" }),
  });
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "CONTENTION");
  assert.equal(out.failure.retryable, true);
});

test("the best instructor is chosen on the plan they would deliver", async () => {
  const a = everyDay(5, [H(10)]); // A: 5 preferred + 5 non-preferred
  for (let i = 5; i < 10; i++) a[day(i)] = [H(14)];
  const { deps, calls } = makeDeps({ A: a, B: everyDay(12, [H(10)]) }); // B: all preferred
  const out = await schedulePlan({
    deps, customerId: "s1", courseId: "c1", geo: null, startDate: D0,
    preferredStartMinutes: [H(10)], totalLessons: 10, holdTtlSeconds: 900,
  });
  assert.equal(out.plan.instructorId, "B");
  assert.equal(calls.holds[0].instructorId, "B");
});

test("proposalToPlan keeps the shape the booking flow expects", () => {
  const plan = proposalToPlan({
    ok: true, instructorId: "I1", holdId: "hg", expiresAt: null, stage: "ext-strict", score: 1,
    confirmed: false, breachCount: 0, nextMonthCount: 1,
    classes: [{ classNo: 1, slot: { slotId: "x", instructorId: "I1", day: "2026-12-31", startMin: 600, endMin: 660 }, rank: 1, breached: false, monthOffset: 0 },
              { classNo: 2, slot: { slotId: "y", instructorId: "I1", day: "2027-01-02", startMin: 600, endMin: 660 }, rank: 1, breached: false, monthOffset: 1 }],
  });
  assert.deepEqual(Object.keys(plan.lessons[0]).sort(), ["date", "day", "end_time", "lesson", "start_time"]);
  assert.equal(plan.lessons[1].day, "saturday");
  assert.equal(plan.nextMonthCount, 1);
});
