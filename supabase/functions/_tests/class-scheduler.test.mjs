// Class slot scheduling, v2 specification. Port of the reference suite (27 tests) plus a brute-force
// optimality check and extra invariants. Pure: no database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ClassScheduler,
  DEFAULT_CLASS_SCHEDULER_CONFIG as DEFAULT,
  USER_MESSAGES,
  addMonthsIso,
  isoToOrd,
  maxClasses,
  ordToIso,
  rankOf,
  solve,
  validateClassSchedulerConfig,
} from "../_shared/classScheduler.ts";

const D0 = "2026-12-01"; // first window: Dec 1..Dec 31 (offsets 0..30)
const P = [
  { startMin: 360, endMin: 420 }, // 06-07 = P1
  { startMin: 420, endMin: 480 }, // 07-08 = P2
  { startMin: 480, endMin: 540 }, // 08-09 = P3
];
const H = (h) => h * 60;
const dayAt = (off) => ordToIso(isoToOrd(D0) + off);

class FakeRepo {
  constructor(byInstructor, assigned = {}) {
    this.byInstructor = byInstructor;
    this.assigned = assigned;
    this.status = new Map();
    this.holds = new Map();
    this.n = 0;
    this.steal = new Set();
    this.releaseAfterFail = new Set();
    this.fetchCalls = [];
    this.confirmFailures = 0;
    this.dupe = false;
    for (const list of Object.values(byInstructor)) for (const s of list) this.status.set(s.slotId, "free");
  }
  async instructorsFor() {
    return Object.keys(this.byInstructor);
  }
  async freeSlots(ids, start, end) {
    this.fetchCalls.push([start, end]);
    const out = {};
    for (const id of ids) {
      out[id] = (this.byInstructor[id] ?? []).filter(
        (s) => s.day >= start && s.day <= end && this.status.get(s.slotId) === "free",
      );
      if (this.dupe) out[id] = [...out[id], ...out[id]];
    }
    return out;
  }
  async activeAssignment(c, course) {
    return this.assigned[`${c}|${course}`] ?? null;
  }
  async releaseCustomerHolds(c, course) {
    for (const [hid, h] of [...this.holds]) if (h.customerId === c && h.courseId === course) await this.releaseHold(hid);
  }
  async placeHolds(h) {
    for (const s of this.steal) this.status.set(s, "held");
    this.steal.clear();
    const lost = h.slotIds.filter((id) => this.status.get(id) !== "free");
    if (lost.length) {
      for (const id of lost) if (this.releaseAfterFail.has(id)) this.status.set(id, "free");
      return { ok: false, lostSlotIds: lost };
    }
    for (const id of h.slotIds) this.status.set(id, "held");
    this.n += 1;
    const holdId = `h${this.n}`;
    this.holds.set(holdId, { customerId: h.customerId, courseId: h.courseId, slotIds: h.slotIds });
    return { ok: true, holdId, expiresAt: "2026-12-01T00:10:00.000Z" };
  }
  async confirmHold(holdId) {
    if (this.confirmFailures > 0) {
      this.confirmFailures -= 1;
      return false;
    }
    for (const id of this.holds.get(holdId).slotIds) this.status.set(id, "booked");
    return true;
  }
  async releaseHold(holdId) {
    const h = this.holds.get(holdId);
    if (!h) return;
    this.holds.delete(holdId);
    for (const id of h.slotIds) if (this.status.get(id) === "held") this.status.set(id, "free");
  }
  held() {
    return [...this.status.values()].filter((v) => v === "held").length;
  }
}

function mk(iid, spec) {
  return spec.map(([o, h]) => ({
    slotId: `${iid}-${o}-${h}`,
    instructorId: iid,
    day: dayAt(o),
    startMin: H(h),
    endMin: H(h) + 60,
  }));
}

const req = (customerId = "c1", prefs = P, extra = {}) => ({
  customerId,
  courseId: "course1",
  geo: [0, 0],
  prefs,
  start: D0,
  ...extra,
});
const PREF = (days) => days.map((d) => [d, 6]);
const NON = (days) => days.map((d) => [d, 12]);
const cfgWith = (over) => ({ ...DEFAULT, ...over });

// ───────────── core ─────────────

test("boundary: exactly T preferred days qualifies on stage 1", async () => {
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) })).propose(req());
  assert.equal(out.ok, true);
  assert.deepEqual(out.classes.map((c) => c.rank), Array(10).fill(1));
  assert.equal(out.stage, "cur-strict");
});

test("lexicographic between instructors: P2 beats P3 when P1 ties (not a blended score)", async () => {
  const days = [0, 1, 2, 3, 4];
  const a = mk("A", [...PREF(days), ...[5, 6, 7, 8, 9].map((i) => [i, 8])]);
  const b = mk("B", [...PREF(days), ...[5, 6, 7, 8, 9].map((i) => [i, 7])]);
  const out = await new ClassScheduler(new FakeRepo({ A: a, B: b })).propose(req());
  assert.equal(out.instructorId, "B");
});

test("one class per day, topmost band kept when several bands share a day", async () => {
  const spec = [];
  for (let i = 0; i < 10; i++) for (const h of [6, 7, 8]) spec.push([i, h]);
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) })).propose(req());
  assert.equal(new Set(out.classes.map((c) => c.slot.day)).size, 10);
  assert.ok(out.classes.every((c) => c.rank === 1));
});

test("full containment: straddling or oversized slots are non-preferred", () => {
  assert.equal(rankOf({ startMin: 360, endMin: 420 }, P), 1); // exactly inside P1
  assert.equal(rankOf({ startMin: 390, endMin: 450 }, P), 0); // crosses the P1/P2 edge
  assert.equal(rankOf({ startMin: 360, endMin: 480 }, P), 0); // longer than the band
});

test("DP matches brute force on 300 random cases (gaps 0-2, ranks 0-3)", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const randInt = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = (arr, k) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, k);
  };
  const key = (chosen, curEnd) => {
    const ranks = chosen.map((c) => c.rank);
    return [
      chosen.filter((c) => c.ord <= curEnd).length,
      ranks.filter((r) => r > 0).length,
      ranks.filter((r) => r === 1).length,
      ranks.filter((r) => r === 2).length,
      ranks.filter((r) => r === 3).length,
      -chosen[chosen.length - 1].ord,
    ];
  };
  const cmp = (a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };
  const combos = (arr, k) => {
    const out = [];
    const rec = (start, acc) => {
      if (acc.length === k) return out.push(acc.slice());
      for (let i = start; i < arr.length; i++) {
        acc.push(arr[i]);
        rec(i + 1, acc);
        acc.pop();
      }
    };
    rec(0, []);
    return out;
  };
  const base = isoToOrd(D0);
  for (let trial = 0; trial < 300; trial++) {
    const T = randInt(1, 4);
    const gap = randInt(0, 2);
    const cfg = cfgWith({ classCount: T, minGapDays: gap });
    const days = pick([...Array(14).keys()], randInt(T, 9)).sort((a, b) => a - b);
    const view = days.map((d) => ({
      ord: base + d,
      rank: randInt(0, 3),
      slot: { slotId: `s${d}`, instructorId: "A", day: dayAt(d), startMin: 0, endMin: 1 },
    }));
    const curEnd = base + 6;
    const got = solve(view, cfg, curEnd);
    let best = null;
    for (const c of combos(view, T)) {
      let ok = true;
      for (let i = 0; i + 1 < c.length; i++) if (c[i + 1].ord - c[i].ord < gap + 1) ok = false;
      if (!ok) continue;
      const k = key(c, curEnd);
      if (best === null || cmp(k, best) > 0) best = k;
    }
    if (best === null) assert.equal(got, null, `trial ${trial}: expected no plan`);
    else {
      assert.ok(got, `trial ${trial}: expected a plan`);
      assert.deepEqual(key(got.items, curEnd), best, `trial ${trial}`);
    }
  }
});

// ───────────── preference count ─────────────

test("one preference: other bands are non-preferred; falls to cur-breach", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4]), ...[5, 6, 7, 8, 9].map((i) => [i, 7])];
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) })).propose(req("c1", P.slice(0, 1)));
  assert.equal(out.stage, "cur-breach");
  assert.equal(out.breachCount, 5);
  const ok = await new ClassScheduler(new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) })).propose(req("c1", P.slice(0, 1)));
  assert.equal(ok.stage, "cur-strict");
  assert.equal(ok.breachCount, 0);
});

test("two preferences: P1+P2 usable; P3-band slots are non-preferred", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4]), ...[5, 6, 7, 8, 9].map((i) => [i, 7])];
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) })).propose(req("c1", P.slice(0, 2)));
  assert.equal(out.stage, "cur-strict");
  assert.deepEqual(out.classes.map((c) => c.rank), [1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
  const spec3 = [...PREF([0, 1, 2, 3, 4]), ...[5, 6, 7, 8, 9].map((i) => [i, 8])];
  const out3 = await new ClassScheduler(new FakeRepo({ A: mk("A", spec3) })).propose(req("c1", P.slice(0, 2)));
  assert.equal(out3.stage, "cur-breach");
  assert.equal(out3.breachCount, 5);
});

test("ranking with fewer preferences: 10xP1 beats 5xP1 + 5xP2", async () => {
  const a = mk("A", [...PREF([0, 1, 2, 3, 4]), ...[5, 6, 7, 8, 9].map((i) => [i, 7])]);
  const b = mk("B", PREF([...Array(10).keys()]));
  const out = await new ClassScheduler(new FakeRepo({ A: a, B: b })).propose(req("c1", P.slice(0, 2)));
  assert.equal(out.instructorId, "B");
});

test("DP with only P1 picks the rank-1 days", () => {
  const cfg = cfgWith({ classCount: 2 });
  const view = [
    { ord: isoToOrd(D0), rank: 0, slot: { slotId: "s0", instructorId: "A", day: D0, startMin: 0, endMin: 1 } },
    { ord: isoToOrd(D0) + 1, rank: 1, slot: { slotId: "s1", instructorId: "A", day: dayAt(1), startMin: 0, endMin: 1 } },
    { ord: isoToOrd(D0) + 2, rank: 1, slot: { slotId: "s2", instructorId: "A", day: dayAt(2), startMin: 0, endMin: 1 } },
  ];
  const got = solve(view, cfg, isoToOrd(D0) + 30);
  assert.deepEqual(got.items.map((c) => c.rank), [1, 1]);
});

// ───────────── ladder ─────────────

test("stage 1: all preferred in the first month; one availability read only", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(12).keys()])) });
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(out.stage, "cur-strict");
  assert.equal(r.fetchCalls.length, 1);
});

test("stage 2: non-preferred this month beats moving to next month", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4, 5, 6, 7]), ...NON([8, 9]), ...PREF([31, 32, 33, 34, 35])];
  const r = new FakeRepo({ A: mk("A", spec) });
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(out.stage, "cur-breach");
  assert.equal(out.breachCount, 2);
  assert.equal(out.nextMonthCount, 0);
  assert.equal(r.fetchCalls.length, 1);
});

test("stage 3: next month keeps preferences, first month used first", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4, 5, 6, 7]), ...PREF([31, 32, 33, 34, 35])];
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) })).propose(req());
  assert.equal(out.stage, "ext-strict");
  assert.deepEqual(out.classes.map((c) => c.monthOffset), [0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
  assert.equal(out.breachCount, 0);
});

test("stage 4: last resort fills the first month, then next month with 2 breaches", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4, 5]), ...PREF([31, 32]), ...NON([33, 34, 35])];
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) })).propose(req());
  assert.equal(out.stage, "ext-breach");
  assert.deepEqual(out.classes.map((c) => c.monthOffset), [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
  assert.equal(out.breachCount, 2);
});

test("last resort can be disabled: ends in INSUFFICIENT_SLOTS", async () => {
  const spec = [...PREF([0, 1, 2, 3, 4, 5]), ...PREF([31, 32]), ...NON([33, 34, 35])];
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", spec) }), cfgWith({ allowExtBreach: false })).propose(req());
  assert.equal(out.reason, "INSUFFICIENT_SLOTS");
  assert.equal(out.detail.bestPreferredDaysFirstMonth, 6);
});

test("optional minimum gap is enforced", async () => {
  const out = await new ClassScheduler(new FakeRepo({ A: mk("A", PREF([...Array(40).keys()])) }), cfgWith({ minGapDays: 1 })).propose(req());
  const ords = out.classes.map((c) => isoToOrd(c.slot.day));
  assert.ok(ords.slice(1).every((o, i) => o - ords[i] >= 2));
});

// ───────────── robustness ─────────────

test("failure reasons: no instructor / no slots / insufficient", async () => {
  assert.equal((await new ClassScheduler(new FakeRepo({})).propose(req())).reason, "NO_INSTRUCTOR");
  assert.equal((await new ClassScheduler(new FakeRepo({ A: [] })).propose(req())).reason, "NO_AVAILABILITY");
  assert.equal((await new ClassScheduler(new FakeRepo({ A: mk("A", PREF([0, 1, 2, 3])) })).propose(req())).reason, "INSUFFICIENT_SLOTS");
});

test("result flags: ok / retryable / userMessage; a failure leaves nothing held", async () => {
  const good = await new ClassScheduler(new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) })).propose(req());
  assert.equal(good.ok, true);
  const r = new FakeRepo({ A: mk("A", PREF([0, 1, 2, 3])) });
  const bad = await new ClassScheduler(r).propose(req());
  assert.equal(bad.ok, false);
  assert.equal(bad.retryable, false);
  assert.ok(bad.userMessage);
  assert.equal(r.held(), 0);
  assert.equal(bad.userMessage, USER_MESSAGES.INSUFFICIENT_SLOTS);
  assert.equal(
    Object.keys(USER_MESSAGES).sort().join(","),
    "ALREADY_ASSIGNED,CONFIRM_FAILED,CONTENTION,INSUFFICIENT_SLOTS,INVALID_REQUEST,NO_AVAILABILITY,NO_INSTRUCTOR",
  );
});

test("invalid requests and config are rejected", async () => {
  const s = new ClassScheduler(new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) }));
  assert.equal((await s.propose(req("c1", []))).reason, "INVALID_REQUEST");
  assert.equal((await s.propose(req("c1", [...P, P[0]]))).reason, "INVALID_REQUEST");
  assert.equal((await s.propose(req(""))).reason, "INVALID_REQUEST");
  assert.equal((await s.propose(req("c1", [{ startMin: 500, endMin: 400 }]))).reason, "INVALID_REQUEST");
  assert.equal((await s.propose(req("c1", P, { start: "2026-02-30" }))).reason, "INVALID_REQUEST");
  assert.throws(() => new ClassScheduler(new FakeRepo({}), cfgWith({ classCount: 0 })));
});

test("one instructor per customer per course: ALREADY_ASSIGNED", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) }, { "c1|course1": "A" });
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(out.reason, "ALREADY_ASSIGNED");
  assert.equal(out.detail.instructorId, "A");
});

test("re-proposing replaces the customer's own hold (never double-held)", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  const s = new ClassScheduler(r);
  const o1 = await s.propose(req());
  const o2 = await s.propose(req());
  assert.equal(o2.ok, true);
  assert.deepEqual(new Set(o1.classes.map((c) => c.slot.slotId)), new Set(o2.classes.map((c) => c.slot.slotId)));
  assert.equal(r.held(), 10);
});

test("duplicate slots from the repo are ignored", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  r.dupe = true;
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(new Set(out.classes.map((c) => c.slot.slotId)).size, 10);
});

test("contention: a stolen slot triggers a re-solve that avoids it", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(12).keys()])) });
  r.steal = new Set(["A-0-6"]);
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(out.ok, true);
  assert.ok(!out.classes.some((c) => c.slot.slotId === "A-0-6"));
  assert.equal(out.stage, "cur-strict");
});

test("contention: falls to the next-best instructor", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])), B: mk("B", [...Array(10).keys()].map((i) => [i, 7])) });
  r.steal = new Set(["A-3-6"]);
  assert.equal((await new ClassScheduler(r).propose(req())).instructorId, "B");
});

test("stale data: a fresh re-read keeps preferences (no needless breach)", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  r.steal = new Set(["A-3-6"]);
  r.releaseAfterFail = new Set(["A-3-6"]);
  const out = await new ClassScheduler(r).propose(req());
  assert.equal(out.stage, "cur-strict");
  assert.equal(out.breachCount, 0);
});

test("two customers never share slots", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(20).keys()])) });
  const s = new ClassScheduler(r);
  const a = new Set((await s.propose(req("c1"))).classes.map((c) => c.slot.slotId));
  const b = (await s.propose(req("c2"))).classes.map((c) => c.slot.slotId);
  assert.equal(b.filter((x) => a.has(x)).length, 0);
});

test("book(): recovers when the first confirm fails", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  r.confirmFailures = 1;
  const out = await new ClassScheduler(r).book(req());
  assert.equal(out.ok, true);
  assert.equal(out.confirmed, true);
});

test("book(): gives up after repeated confirm failure with CONFIRM_FAILED (retryable)", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  r.confirmFailures = 5;
  const out = await new ClassScheduler(r).book(req());
  assert.equal(out.reason, "CONFIRM_FAILED");
  assert.equal(out.retryable, true);
});

// ───────────── extra invariants (beyond the spec's list) ─────────────

test("worked example (spec §14.1, T=3): both instructors score 996, tie goes to lower id A", async () => {
  const A = mk("A", [[0, 6], [1, 7], [2, 6], [3, 8]]);
  const B = mk("B", [[0, 6], [1, 6], [2, 7]]);
  const out = await new ClassScheduler(new FakeRepo({ A, B }), cfgWith({ classCount: 3 })).propose(req());
  assert.equal(out.ok, true);
  assert.equal(out.score, 996);
  assert.equal(out.instructorId, "A");
});

test("tie on score: earlier finish wins even when its id sorts later", async () => {
  const z = mk("Z", PREF([...Array(10).keys()]));
  const a = mk("A", [...PREF([...Array(9).keys()]), [12, 6]]);
  const out = await new ClassScheduler(new FakeRepo({ A: a, Z: z })).propose(req());
  assert.equal(out.instructorId, "Z");
});

test("book() releases the hold when confirm fails (no leaked holds)", async () => {
  const r = new FakeRepo({ A: mk("A", PREF([...Array(10).keys()])) });
  r.confirmFailures = 5;
  await new ClassScheduler(r).book(req());
  assert.equal(r.held(), 0);
});

test("config validation and date helpers", () => {
  assert.throws(() => validateClassSchedulerConfig(cfgWith({ maxRefreshes: -1 })));
  assert.throws(() => validateClassSchedulerConfig(cfgWith({ holdTtlSeconds: 0 })));
  assert.equal(addMonthsIso("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonthsIso("2028-01-31", 1), "2028-02-29");
  assert.equal(maxClasses([0, 1, 2, 3], 1), 2);
});
