// The learner-preference scheduler under realistic load: many learners at once, a shared instructor calendar with the
// same rules as the database (30-minute buffer, atomic all-or-nothing holds), stale reads that cause real contention.
// Checks the six rules the owner set: no wasted instructor time, 30-minute gaps, one class a day, the learner's windows
// are never broken (the second month is used instead), bounded work under traffic, and a clear `false`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { isoToOrd, ordToIso } from "../_shared/classScheduler.ts";
import { BAND_MINUTES, dowOfOrd, insideWindows, normalizeLearnerPrefs, windowsByDay } from "../_shared/learnerWindows.ts";
import { DEFAULT_LEARNER_SCHEDULER_CONFIG, LearnerWindowScheduler, stageEndOrd } from "../_shared/learnerWindowScheduler.ts";

const TODAY = "2026-12-01";
const START = "2026-12-07"; // a Monday
const L = 60, B = 30, OPEN = 360, CLOSE = 1200, CLASSES = 8, CLASS_COUNT = 8;
const PITCH = L + B;

// ───────────────────────── a seeded random source ─────────────────────────
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// ───────────────────────── the calendar world (same rules as the database) ─────────────────────────
function makeWorld(instructorIds) {
  const blocks = new Map(instructorIds.map((id) => [id, new Map()])); // id -> ord -> [{start, owner}]
  const isFree = (id, ord, s) => {
    for (const b of blocks.get(id).get(ord) ?? []) if (!(s + L + B <= b.start || s >= b.start + L + B)) return false;
    return true;
  };
  const freeStarts = (id, ord) => {
    const out = [];
    for (let s = OPEN; s + L <= CLOSE; s += 30) if (isFree(id, ord, s)) out.push(s);
    return out;
  };
  const add = (id, ord, s, owner) => {
    const day = blocks.get(id).get(ord) ?? [];
    day.push({ start: s, owner });
    blocks.get(id).set(ord, day);
  };
  const stats = { reads: 0, holdCalls: 0, holdRefused: 0 };
  const holdsBy = new Map(); // customer -> [{id, ord, s}]
  const tick = () => new Promise((r) => setImmediate(r)); // lets other requests run between a read and a hold: stale reads
  const repo = {
    async instructorsFor() { return [...instructorIds]; },
    async freeSlots(ids, fromIso, toIso) {
      stats.reads++;
      await tick();
      const out = {};
      for (const id of ids) {
        out[id] = [];
        for (let o = isoToOrd(fromIso); o <= isoToOrd(toIso); o++) {
          for (const s of freeStarts(id, o)) out[id].push({ slotId: `${id}|${ordToIso(o)}|${s}`, instructorId: id, day: ordToIso(o), startMin: s, endMin: s + L });
        }
      }
      return out;
    },
    async activeAssignment() { return null; },
    async releaseCustomerHolds(customerId) {
      for (const h of holdsBy.get(customerId) ?? []) {
        const day = blocks.get(h.id).get(h.ord) ?? [];
        blocks.get(h.id).set(h.ord, day.filter((b) => !(b.start === h.s && b.owner === customerId)));
      }
      holdsBy.delete(customerId);
    },
    async placeHolds(req) {
      stats.holdCalls++;
      await tick();
      // atomic, all or nothing, re-checked against the CURRENT calendar (the database's advisory-locked check)
      const parsed = req.slotIds.map((sid) => { const [id, iso, s] = sid.split("|"); return { sid, id, ord: isoToOrd(iso), s: Number(s) }; });
      const lost = parsed.filter((p) => !isFree(p.id, p.ord, p.s)).map((p) => p.sid);
      if (lost.length) { stats.holdRefused++; return { ok: false, lostSlotIds: lost }; }
      for (const p of parsed) add(p.id, p.ord, p.s, req.customerId);
      holdsBy.set(req.customerId, parsed.map((p) => ({ id: p.id, ord: p.ord, s: p.s })));
      return { ok: true, holdId: `h-${req.customerId}`, expiresAt: "2026-12-01T10:00:00Z" };
    },
    async confirmHold() { return true; },
    async releaseHold() {},
  };
  return { repo, blocks, isFree, freeStarts, add, stats, holdsBy };
}

/**
 * Production builds each request's availability grid once and serves reads from memory, so a retry only sees new data
 * when it asks for a fresh read. This wrapper behaves the same way: a request-local cache that only refreshes on
 * `fresh: true`. (A repository that always reads live would hide exactly the failure this guards against.)
 */
function cachedRepo(world) {
  const cache = new Map();
  return {
    ...world.repo,
    async freeSlots(ids, from, to, opts) {
      const key = `${ids.join(",")}|${from}|${to}`;
      if (opts?.fresh) cache.clear();
      if (!cache.has(key)) cache.set(key, await world.repo.freeSlots(ids, from, to));
      return cache.get(key);
    },
  };
}
const proposeFor = (world, l, over = {}) => new LearnerWindowScheduler(cachedRepo(world), { ...cfg, ...over }).propose(request(l));

// ───────────────────────── demand ─────────────────────────
const PEAK = ["6-9", "9-12", "15-18", "18-21"];
function learner(i, rand) {
  const flexible = rand() < 0.08;
  const cells = [];
  if (!flexible) {
    const n = 2 + Math.floor(rand() * 6);
    for (let k = 0; k < n; k++) cells.push({ day: Math.floor(rand() * 7), timeSlot: PEAK[Math.floor(rand() * PEAK.length)] });
  }
  const startOffset = Math.floor(rand() * 10);
  const startDate = ordToIso(isoToOrd(START) + startOffset);
  const prefs = normalizeLearnerPrefs({ startDate, flexible, slots: cells, twoHourDays: rand() < 0.3 ? [1, 3] : [] }, TODAY);
  return { id: `L${i}`, prefs: prefs.ok ? prefs.value : null };
}

const cfg = { ...DEFAULT_LEARNER_SCHEDULER_CONFIG, classCount: CLASSES, retryJitterMs: 0 };
const request = (l) => ({ customerId: l.id, courseId: "course", geo: null, prefs: l.prefs, requestId: l.id });

// ───────────────────────── checks on the final calendar ─────────────────────────
function assertCalendarIsSound(world, ids) {
  for (const id of ids) {
    for (const [ord, day] of world.blocks.get(id)) {
      const sorted = [...day].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) {
        assert.ok(sorted[i].start - (sorted[i - 1].start + L) >= B, `${id} ${ordToIso(ord)}: classes ${sorted[i - 1].start} and ${sorted[i].start} are closer than ${B} minutes`);
      }
      for (const b of sorted) assert.ok(b.start >= OPEN && b.start + L <= CLOSE, "inside working hours");
    }
  }
}

function assertPlanIsSound(l, out, CLASSES = CLASS_COUNT) {
  const w = windowsByDay(l.prefs);
  const startOrd = isoToOrd(l.prefs.startDate);
  const end2 = stageEndOrd(l.prefs.startDate, 2);
  assert.equal(out.classes.length, CLASSES, "exactly the course, never partial");
  assert.equal(new Set(out.classes.map((c) => c.slot.instructorId)).size, 1, "one instructor");
  const days = out.classes.map((c) => c.slot.day);
  assert.equal(new Set(days).size, CLASSES, `one class a day for ${l.id}`);
  for (const c of out.classes) {
    const ord = isoToOrd(c.slot.day);
    assert.ok(ord >= startOrd && ord <= end2, "between the start date and two months later");
    assert.ok(insideWindows(w.get(dowOfOrd(ord)), c.slot.startMin, c.slot.endMin), `${l.id}: inside the learner's own windows (never broken, even in month two)`);
  }
}

// ───────────────────────── the traffic test ─────────────────────────
test("high traffic: 240 learners at once on 5 instructors keep every rule, with bounded work", async () => {
  const ids = ["i1", "i2", "i3", "i4", "i5"];
  const world = makeWorld(ids);
  const rand = rng(2026);
  const learners = Array.from({ length: 240 }, (_, i) => learner(i, rand)).filter((l) => l.prefs);

  const t0 = performance.now();
  const results = new Map();
  // waves of 60 simultaneous requests: every request reads, then holds, interleaved with the others
  for (let i = 0; i < learners.length; i += 60) {
    await Promise.all(learners.slice(i, i + 60).map(async (l) => results.set(l.id, await proposeFor(world, l))));
  }
  const ms = performance.now() - t0;

  let ok = 0, no = 0, contention = 0;
  for (const l of learners) {
    const out = results.get(l.id);
    if (out.ok) { ok++; assertPlanIsSound(l, out); continue; }
    no++;
    if (out.reason === "CONTENTION") contention++;
    assert.ok(["INSUFFICIENT_SLOTS", "NO_AVAILABILITY", "CONTENTION"].includes(out.reason), out.reason);
    assert.equal(typeof out.userMessage, "string");
    assert.ok(out.userMessage.length > 20, "a clear, human 'no'");
    assert.equal(world.holdsBy.has(l.id), false, `a 'false' answer holds nothing (${l.id})`);
  }
  assertCalendarIsSound(world, ids);
  // what the calendar holds is exactly what was promised: no slot is held twice, nobody holds more than one course
  let heldTotal = 0;
  for (const id of ids) for (const day of world.blocks.get(id).values()) heldTotal += day.length;
  assert.equal(heldTotal, ok * CLASSES, "every held class belongs to one successful plan");

  const perReq = world.stats.reads / learners.length;
  console.log(`   traffic: ${learners.length} learners, ${ok} scheduled, ${no} told no (${contention} by contention), ${ms.toFixed(0)} ms, ${(ms / learners.length).toFixed(1)} ms each, ${perReq.toFixed(2)} reads and ${(world.stats.holdCalls / learners.length).toFixed(2)} hold attempts per request`);
  assert.ok(ok > 40, `only ${ok} learners scheduled`);
  assert.ok(perReq <= 4, `${perReq} reads per request`);
  assert.ok(world.stats.holdCalls / learners.length <= 6, "hold attempts stay small even under contention");
  assert.ok(ms / learners.length < 150, `${(ms / learners.length).toFixed(1)} ms per request is too slow`);
  assert.ok(contention / learners.length < 0.1, `${contention} learners were refused by contention: the load is not being spread`);
});

test("work per request does not grow with the number of learners already scheduled", async () => {
  const ids = ["i1", "i2", "i3", "i4", "i5", "i6"];
  const world = makeWorld(ids);
  const rand = rng(7);
  const timings = [];
  for (let wave = 0; wave < 4; wave++) {
    const batch = Array.from({ length: 40 }, (_, i) => learner(wave * 40 + i, rand)).filter((l) => l.prefs);
    const t0 = performance.now();
    await Promise.all(batch.map((l) => proposeFor(world, l)));
    timings.push((performance.now() - t0) / batch.length);
  }
  console.log(`   ms per request by wave: ${timings.map((t) => t.toFixed(1)).join(", ")}`);
  assert.ok(timings[3] < timings[0] * 4 + 20, `the last wave is much slower than the first: ${timings.map((t) => t.toFixed(1))}`);
});

test("equally good instructors are shared out, not all queued on the lowest id", async () => {
  const ids = ["i1", "i2", "i3", "i4"];
  const world = makeWorld(ids);
  const chosen = new Map();
  const rand = rng(99);
  for (let i = 0; i < 40; i++) {
    const l = { id: `S${i}`, prefs: normalizeLearnerPrefs({ startDate: ordToIso(isoToOrd(START) + (i % 3) * 7), flexible: false, slots: [{ day: 1 + (i % 5), timeSlot: "9-12" }, { day: 1 + ((i + 1) % 5), timeSlot: "9-12" }, { day: 1 + ((i + 2) % 5), timeSlot: "9-12" }, { day: 1 + ((i + 3) % 5), timeSlot: "9-12" }] }, TODAY).value };
    const out = await proposeFor(world, l);
    if (out.ok) chosen.set(out.instructorId, (chosen.get(out.instructorId) ?? 0) + 1);
    void rand;
  }
  console.log(`   learners per instructor: ${JSON.stringify(Object.fromEntries(chosen))}`);
  assert.ok(chosen.size >= 3, `only ${chosen.size} instructors were used`);
  assert.ok(Math.max(...chosen.values()) <= 20, "no instructor takes half of everyone");
});

// ───────────────────────── efficiency against a naive scheduler ─────────────────────────

/** The obvious scheduler: lowest-id instructor that can do it, each class at the earliest free start inside the window. */
function naiveSchedule(world, ids, l) {
  const w = windowsByDay(l.prefs);
  const startOrd = isoToOrd(l.prefs.startDate);
  const end = stageEndOrd(l.prefs.startDate, 2);
  for (const id of ids) {
    const picks = [];
    for (let o = startOrd; o <= end && picks.length < CLASSES; o++) {
      const s = world.freeStarts(id, o).find((x) => insideWindows(w.get(dowOfOrd(o)), x, x + L));
      if (s !== undefined) picks.push([o, s]);
    }
    if (picks.length === CLASSES) { for (const [o, s] of picks) world.add(id, o, s, l.id); return picks.map((x) => x[0]); }
  }
  return null;
}

test("efficiency: against first-fit on an overloaded calendar, learners start and finish earlier and nearly as many are served", async () => {
  // 3 instructors, 200 learners all wanting peak times: far more demand than the calendar can take
  let tightServed = 0, naiveServed = 0, tightFirst = 0, tightEnd = 0, naiveFirst = 0, naiveEnd = 0;
  for (const seed of [1, 2]) {
    const ids = ["i1", "i2", "i3"];
    const rand = rng(seed * 7919);
    const learners = Array.from({ length: 200 }, (_, i) => learner(i, rand)).filter((l) => l.prefs);

    const naiveWorld = makeWorld(ids);
    for (const l of learners) {
      const days = naiveSchedule(naiveWorld, ids, l);
      if (!days) continue;
      naiveServed++;
      naiveFirst += days[0] - isoToOrd(l.prefs.startDate);
      naiveEnd += days[days.length - 1] - isoToOrd(l.prefs.startDate);
    }

    const tightWorld = makeWorld(ids);
    for (const l of learners) {
      const out = await proposeFor(tightWorld, l);
      if (!out.ok) continue;
      tightServed++;
      assertPlanIsSound(l, out);
      tightFirst += isoToOrd(out.classes[0].slot.day) - isoToOrd(l.prefs.startDate);
      tightEnd += isoToOrd(out.efficiency.endDate) - isoToOrd(l.prefs.startDate);
    }
    assertCalendarIsSound(tightWorld, ids);
  }
  const f = (n) => n.toFixed(1);
  console.log(`   served: tight ${tightServed} vs naive ${naiveServed}; first class ${f(tightFirst / tightServed)} vs ${f(naiveFirst / naiveServed)} days after the start date; finish ${f(tightEnd / tightServed)} vs ${f(naiveEnd / naiveServed)} days`);
  // The learner's preference is delivered at least as well: earlier first class and earlier finish than first-fit.
  assert.ok(tightFirst / tightServed <= naiveFirst / naiveServed, "classes start no later than with first-fit");
  assert.ok(tightEnd / tightServed <= naiveEnd / naiveServed, "courses finish no later than with first-fit");
  // ...while using the calendar nearly as well. First-fit fills the lowest instructor first and lets courses drag on, so
  // under deliberate overload it fits a few more learners in; the tight scheduler must stay within 8% of it.
  assert.ok(tightServed >= naiveServed * 0.92, `tight served ${tightServed}, first-fit ${naiveServed}`);
});

// ───────────────────────── the rules, one at a time ─────────────────────────
const staticRepo = (perDay) => ({
  async instructorsFor() { return ["a"]; },
  async freeSlots(_ids, f, t) {
    const out = { a: [] };
    for (let o = isoToOrd(f); o <= isoToOrd(t); o++) for (const s of perDay(o)) out.a.push({ slotId: `a|${ordToIso(o)}|${s}`, instructorId: "a", day: ordToIso(o), startMin: s, endMin: s + L });
    return out;
  },
  async activeAssignment() { return null; },
  async releaseCustomerHolds() {},
  async placeHolds() { return { ok: true, holdId: "h", expiresAt: "x" }; },
  async confirmHold() { return true; },
  async releaseHold() {},
});
const everyDay = (starts) => () => starts;
const prefs = (over) => normalizeLearnerPrefs({ startDate: START, ...over }, TODAY).value;

test("the learner's windows are never broken: the second month is used instead, and if even that cannot, the answer is false", async () => {
  // Mondays 6-9 only: month one has 5 Mondays, so a 6-class course finishes in month two, always on Monday mornings
  const mondays = (o) => (dowOfOrd(o) === 1 ? [360, 390, 420, 450, 480] : []);
  const out = await new LearnerWindowScheduler(staticRepo(mondays), { ...cfg, classCount: 6 }).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ slots: [{ day: 1, timeSlot: "6-9" }] }) });
  assert.equal(out.ok, true);
  assert.equal(out.stage, "within-2-months");
  assert.ok(out.classes.every((c) => dowOfOrd(isoToOrd(c.slot.day)) === 1 && c.slot.startMin >= 360 && c.slot.endMin <= 540), "still Monday 6-9 AM, nothing was moved");
  // a Monday-only learner needing 12 classes cannot finish in two months: a clear no, nothing placed in other windows
  const no = await new LearnerWindowScheduler(staticRepo(mondays), { ...cfg, classCount: 12 }).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ slots: [{ day: 1, timeSlot: "6-9" }] }) });
  assert.equal(no.ok, false);
  assert.equal(no.reason, "INSUFFICIENT_SLOTS");
  assert.match(no.userMessage, /12 classes/);
  assert.match(no.userMessage, /at most 9 free days/);
  assert.match(no.userMessage, /one class a day/);
  assert.equal(no.detail.required, 12);
  assert.equal(no.detail.shortBy, 3);
});

test("the start date is kept: the first class is never pushed past the start tolerance to save instructor time", async () => {
  const out = await new LearnerWindowScheduler(staticRepo(everyDay(range(360, 1140))), cfg).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ flexible: true, slots: [] }) });
  assert.equal(out.ok, true);
  assert.ok(isoToOrd(out.classes[0].slot.day) <= isoToOrd(START) + DEFAULT_LEARNER_SCHEDULER_CONFIG.startToleranceDays);
  function range(a, b) { const r = []; for (let m = a; m <= b; m += 30) r.push(m); return r; }
});

test("a clear no for each way of not being able to: no instructor, no free time, windows too thin", async () => {
  const none = { ...staticRepo(everyDay([])), async instructorsFor() { return []; } };
  const a = await new LearnerWindowScheduler(none, cfg).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ flexible: true, slots: [] }) });
  assert.deepEqual([a.ok, a.reason], [false, "NO_INSTRUCTOR"]);
  const b = await new LearnerWindowScheduler(staticRepo(everyDay([])), cfg).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ flexible: true, slots: [] }) });
  assert.deepEqual([b.ok, b.reason], [false, "NO_AVAILABILITY"]);
  const c = await new LearnerWindowScheduler(staticRepo(everyDay([360, 390])), cfg).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ slots: [{ day: 3, timeSlot: "18-21" }] }) });
  assert.deepEqual([c.ok, c.reason], [false, "INSUFFICIENT_SLOTS"]);
  assert.match(c.userMessage, /none of the days and times you chose is free/);
  for (const r of [a, b, c]) assert.ok(r.userMessage.length > 20 && r.retryable === false);
});

test("band edges are respected: a class never spills outside the band the learner ticked", async () => {
  const out = await new LearnerWindowScheduler(staticRepo(everyDay([360, 390, 420, 450, 480, 510, 540, 570])), { ...cfg, classCount: 4 }).propose({ customerId: "x", courseId: "c", geo: null, prefs: prefs({ slots: [1, 2, 3, 4, 5].map((d) => ({ day: d, timeSlot: "6-9" })) }) });
  assert.equal(out.ok, true);
  const [lo, hi] = BAND_MINUTES["6-9"];
  for (const c of out.classes) assert.ok(c.slot.startMin >= lo && c.slot.endMin <= hi, `${c.slot.startMin}-${c.slot.endMin} is outside 6-9 AM`);
});

test("the start tolerance is wired through: the learner's own day wins unless the tolerance lets a cheaper day be used", async () => {
  // Monday (the start date): the only 9-12 start wastes instructor capacity. Tuesday onward: perfectly packed days.
  const wasteful = [390, 660, 690, 720, 810, 900, 990, 1050, 1110];
  const perDay = (o) => (o === isoToOrd(START) ? wasteful : [540, 630]);
  const weekdays = prefs({ slots: [1, 2, 3, 4, 5].map((d) => ({ day: d, timeSlot: "9-12" })) });
  const run = (startToleranceDays) =>
    new LearnerWindowScheduler(staticRepo(perDay), { ...cfg, classCount: 1, startToleranceDays }).propose({ customerId: "x", courseId: "c", geo: null, prefs: weekdays });
  const strict = await run(0);
  const loose = await run(2);
  assert.equal(strict.classes[0].slot.day, START, "tolerance 0: the learner's own start day, at a small cost");
  assert.equal(strict.efficiency.waste, 1);
  assert.equal(loose.classes[0].slot.day, ordToIso(isoToOrd(START) + 1), "tolerance 2: the next day, which wastes nothing");
  assert.equal(loose.efficiency.waste, 0);
});

test("a thundering herd: many learners with IDENTICAL requests at the same moment are all scheduled, none told 'try again'", async () => {
  const ids = ["i1", "i2"]; // two instructors, plenty of free time: capacity is not the limit, only the collisions
  const world = makeWorld(ids);
  const same = (i) => ({ id: `H${i}`, prefs: prefs({ slots: [{ day: 3, timeSlot: "9-12" }] }) });
  const herd = Array.from({ length: 8 }, (_, i) => same(i));
  const outs = await Promise.all(herd.map((l) => proposeFor(world, l, { classCount: 2 })));
  const told = outs.filter((o) => !o.ok);
  console.log(`   herd of ${herd.length}: ${outs.length - told.length} scheduled, ${told.length} told no (${told.map((o) => o.reason).join(",")}); ${world.stats.holdCalls} hold attempts, ${world.stats.reads} reads`);
  assert.equal(told.length, 0, "capacity exists for all of them, so nobody is turned away by collisions");
  assertCalendarIsSound(world, ids);
  for (const [i, o] of outs.entries()) assertPlanIsSound(herd[i], o, 2);
});
