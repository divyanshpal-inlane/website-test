// Learner-preference slot scheduling ("learner_v3").
//
// Input is what the learner app's onboarding asks (see learnerWindows.ts): a start date, the days and 3-hour time
// bands the learner is comfortable in (or "flexible"), and the days they can take two back-to-back classes. The output
// is ONE instructor and EVERY class of the course, held, or a clear `false` (a reason-coded failure that holds nothing).
//
// ───────────────────────── the rules, in full ─────────────────────────
// HARD (a plan that breaks one is never produced):
//   H1  Exactly `classCount` classes, no more and no fewer, or a failure. Never a partial course.
//   H2  ONE instructor for the whole course.
//   H3  Every class lies fully inside the learner's comfortable windows (touching bands merge).
//   H4  No class before the start date.
//   H5  ONE class a day for a learner, always. (The "more than 2 hours a day" question was removed, so a day never
//       holds two of this learner's classes; `twoHourDays` in the input is ignored by `propose`.)
//   H6  At least `bufferMinutes` (30) between this learner's classes and any OTHER booking's class with the instructor
//       (the funnel builds the free slots with a gap of at least that, so none that break it are ever visible).
//   H7  Everything finishes inside ONE month of the start date; only if that is impossible, inside TWO months. If not
//       even that, the answer is false. Nothing is ever placed beyond two months.
//   H8  Leave no more than one empty calendar day between successive lessons.
//
// OPTIMISED, in this order, within the earliest stage that works:
//   O1  The learner's preference comes first: the plan starts as early as the start date and their windows allow, and
//       finishes as early as any instructor can manage. A small tolerance (`completionToleranceDays` for the finish and
//       `startToleranceDays` for the first class; defaults 7 and 2 days) is the ONLY slack the learner gives up in exchange for
//       instructor efficiency. The windows themselves are NEVER relaxed: when the first month cannot hold the course the
//       SAME windows are tried over the second month, and if that fails too the answer is false.
//   O2  No wasted instructor time: among plans inside those tolerances, the one that destroys the least of the
//       instructor's remaining capacity. Capacity is counted in the 3-hour bands learners pick (a class at 7:00 in the
//       6-9 band kills two slots, 6:00 or 7:30 kills one), so classes pack aligned: 10 a day instead of 9. Each day's
//       class is placed where it strands the least; across days the exact optimum is found by dynamic programming
//       (not a greedy guess); across instructors the lowest total waste wins; equal choices are spread by a hash of the
//       learner, so concurrent learners do not all queue for the same instructor and the same slots.
//   O3  Fewest "opened" days (days the instructor was untouched), so a whole free day stays whole for the next learner.
//   O4  Earlier finish. O5  Instructor id, so the result is deterministic.
// A learner's own classes keep a consistent time of day whenever that costs the instructor nothing.
//
// Pure: no Deno or database imports. Storage is the same `ClassSchedulerRepo` the previous scheduler used, so the funnel's
// availability, soft-hold and one-instructor-per-course machinery is reused unchanged.

import {
  type ClassAssignment,
  type ClassFailure,
  type ClassProposal,
  type ClassSchedulerRepo,
  type ClassSlot,
  type FailureReason,
  addMonthsIso,
  isoToOrd,
  ordToIso,
} from "./classScheduler.ts";
import { BAND_MINUTES, TIME_BANDS, dowOfOrd, insideWindows, windowsByDay, type DayWindows, type LearnerPrefs } from "./learnerWindows.ts";
import { MAX_LEARNER_LESSON_DAY_DISTANCE } from "./learnerLessonSpacing.ts";

// ───────────────────────── configuration ─────────────────────────

/** A learner may ask to start at most this many days after tomorrow's window opens. */
export const LEARNER_MAX_START_AHEAD_DAYS = 90;
/** Availability is read this many days ahead of tomorrow at most: the latest start plus two months, with margin. */
export const LEARNER_HORIZON_DAYS = 160;

/** The stages, in order: the whole course in one month of the start date; if that is impossible, two months. */
export const STAGE_MONTHS = [1, 2] as const;
export const STAGE_LABEL: Record<number, string> = { 1: "within-1-month", 2: "within-2-months" };

export interface LearnerSchedulerConfig {
  /** Classes required. Exactly this many, or a failure. */
  classCount: number;
  /** Minimum minutes between this learner's class and another booking's class with the same instructor. */
  bufferMinutes: number;
  /** Days later than the earliest possible finish that are accepted in exchange for less wasted instructor time. */
  completionToleranceDays: number;
  /** Days later than the earliest possible FIRST class that are accepted for efficiency (the start the learner asked for is kept). */
  startToleranceDays: number;
  /** After a refused hold, re-read availability before planning again (otherwise the retry plans on stale data and loses again). */
  refreshAfterRefusal: boolean;
  /** After a refused hold wait a random 0..(this x refusals so far) ms before planning again, so learners that collided do not retry in lockstep. */
  retryJitterMs: number;
  holdTtlSeconds: number;
  maxHoldRetries: number;
  maxTotalHoldAttempts: number;
}

export const DEFAULT_LEARNER_SCHEDULER_CONFIG: LearnerSchedulerConfig = {
  classCount: 10,
  bufferMinutes: 30,
  completionToleranceDays: 7,
  startToleranceDays: 2,
  refreshAfterRefusal: true,
  retryJitterMs: 40,
  holdTtlSeconds: 600,
  maxHoldRetries: 5,
  maxTotalHoldAttempts: 25,
};

export function validateLearnerSchedulerConfig(cfg: LearnerSchedulerConfig): LearnerSchedulerConfig {
  const intIn = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
  if (!intIn(cfg.classCount, 1, 500)) throw new Error("invalid scheduler config: classCount");
  if (!intIn(cfg.bufferMinutes, 0, 240)) throw new Error("invalid scheduler config: bufferMinutes");
  if (!intIn(cfg.completionToleranceDays, 0, 30)) throw new Error("invalid scheduler config: completionToleranceDays");
  if (!intIn(cfg.startToleranceDays, 0, 30)) throw new Error("invalid scheduler config: startToleranceDays");
  if (!intIn(cfg.holdTtlSeconds, 1, 86_400)) throw new Error("invalid scheduler config: holdTtlSeconds");
  if (!intIn(cfg.retryJitterMs, 0, 1000)) throw new Error("invalid scheduler config: retryJitterMs");
  if (!intIn(cfg.maxHoldRetries, 1, 20)) throw new Error("invalid scheduler config: maxHoldRetries");
  if (!intIn(cfg.maxTotalHoldAttempts, 1, 200)) throw new Error("invalid scheduler config: maxTotalHoldAttempts");
  return cfg;
}

export interface LearnerRequest {
  customerId: string;
  courseId: string;
  geo: unknown;
  prefs: LearnerPrefs;
  requestId?: string;
}

/** Last day (ordinal) of the stage: the start date plus `months` calendar months, minus a day. */
export function stageEndOrd(startIso: string, months: number): number {
  return isoToOrd(addMonthsIso(startIso, months)) - 1;
}

// ───────────────────────── capacity and waste ─────────────────────────

/**
 * How many more lessons of `lesson` minutes fit in a day whose free lesson starts are `starts`, when two lessons of
 * different bookings must be `buffer` minutes apart. Earliest-first greedy is optimal for equal-length lessons.
 */
export function capacity(starts: readonly number[], lesson: number, buffer: number): number {
  let count = 0;
  let last = -Infinity;
  for (const s of [...starts].sort((a, b) => a - b)) {
    if (s >= last + lesson + buffer) {
      count++;
      last = s;
    }
  }
  return count;
}

/** Free starts that remain usable after a block [blockStart, blockEnd) is taken, with the buffer on both sides. */
export function startsAfterBlock(starts: readonly number[], lesson: number, buffer: number, blockStart: number, blockEnd: number): number[] {
  return starts.filter((t) => t + lesson + buffer <= blockStart || t >= blockEnd + buffer);
}

// ───────────── band-aware capacity: the measure of "wasted" instructor time ─────────────
//
// Learners pick their time in 3-hour bands (6-9, 9-12, ...), so a future class can only be placed where it lies inside
// a band the learner ticked. Capacity is therefore counted band by band: how many whole classes (with the buffer
// between them) still fit INSIDE each band. A class at 7:00 in the 6-9 band wastes a slot (it destroys both the 6:00
// and the 7:30 slot while using one); 6:00 or 7:30 wastes none. Packing like that fits 10 classes a day where packing
// across band edges fits 9, which is the whole point of measuring this way.

const BAND_RANGES: Array<[number, number]> = TIME_BANDS.map((b) => BAND_MINUTES[b]);

/** Which band a class starting at `start` lies fully inside, or -1 (it straddles two bands or is outside them all). */
export function bandIndexOf(start: number, lesson: number): number {
  for (let i = 0; i < BAND_RANGES.length; i++) if (start >= BAND_RANGES[i][0] && start + lesson <= BAND_RANGES[i][1]) return i;
  return -1;
}

/**
 * Band-contained classes that fit in a day with free starts `sorted` (ascending; `bands` = bandIndexOf of each),
 * optionally after a block [blockStart, blockEnd) has been taken (with the buffer on both sides).
 */
function bandCapacity(sorted: readonly number[], bands: readonly number[], lesson: number, buffer: number, blockStart = Infinity, blockEnd = -Infinity): number {
  let count = 0;
  let last = -Infinity;
  let band = -2;
  for (let i = 0; i < sorted.length; i++) {
    const b = bands[i];
    if (b < 0) continue;
    const t = sorted[i];
    if (!(t + lesson + buffer <= blockStart || t >= blockEnd + buffer)) continue; // taken by the block or too close to it
    if (b !== band) {
      band = b;
      last = -Infinity;
    }
    if (t >= last + lesson + buffer) {
      count++;
      last = t;
    }
  }
  return count;
}

/** Wasted capacity of a block of `k` back-to-back classes at `start`: band capacity destroyed beyond the k it uses. */
export function bandWasteOf(starts: readonly number[], lesson: number, buffer: number, start: number, k: number): number {
  const sorted = [...starts].sort((a, b) => a - b);
  const bands = sorted.map((t) => bandIndexOf(t, lesson));
  const before = bandCapacity(sorted, bands, lesson, buffer);
  const after = bandCapacity(sorted, bands, lesson, buffer, start, start + k * lesson);
  return Math.max(0, before - after - k);
}

/** Capacity units a block of `k` lessons would ideally use: the time it takes, in lesson+buffer units, rounded up. */
export function idealUnits(k: number, lesson: number, buffer: number): number {
  return Math.ceil((k * lesson) / (lesson + buffer));
}

/**
 * Wasted capacity of putting a block of `k` back-to-back lessons at `start`: the capacity it destroys beyond the
 * ideal. 0 = the block fits a perfect packing of the day (nothing is stranded); more = it leaves slivers too small to use.
 */
export function wasteOf(starts: readonly number[], lesson: number, buffer: number, start: number, k: number): number {
  const before = capacity(starts, lesson, buffer);
  const after = capacity(startsAfterBlock(starts, lesson, buffer, start, start + k * lesson), lesson, buffer);
  return Math.max(0, before - after - idealUnits(k, lesson, buffer));
}

// ───────────────────────── the days an instructor can offer ─────────────────────────

export interface PlanInput {
  /** The instructor's free lesson starts per day ordinal (30-minute grid), from the repository. */
  free: ReadonlyMap<number, readonly number[]>;
  windows: DayWindows;
  twoHourDows: ReadonlySet<number>;
  startOrd: number;
  /** Last day a class may be on (the end of the stage). */
  endOrd: number;
  classCount: number;
  lesson: number;
  buffer: number;
  /** Spreads equally good start times between learners (a hash of this and the day picks among them). */
  salt?: string;
}

/** What one day can take: a block of `k` back-to-back classes, its least waste, and every start that achieves it. */
export interface DayOption {
  k: 1 | 2;
  waste: number;
  /** Every start (ascending) at the minimum waste: any of them is equally good for the instructor. */
  starts: number[];
}

export interface DayItem {
  ord: number;
  free: readonly number[];
  options: DayOption[];
}

/** Every day the learner is comfortable, the instructor has room and the class fits: with its best option(s). */
export function dayItems(p: PlanInput, cache?: Map<string, DayItem | null>): DayItem[] {
  const items: DayItem[] = [];
  for (let ord = p.startOrd; ord <= p.endOrd; ord++) {
    const dow = dowOfOrd(ord);
    const ranges = p.windows.get(dow);
    if (!ranges) continue;
    const free = p.free.get(ord);
    if (!free || free.length === 0) continue;
    // What a day can offer depends only on its date (through the learner's windows), the lesson length, the buffer and
    // its free starts. A request reuses the answer for every day whose free starts did not change (retries after a
    // refused hold, and instructors with the same free day).
    const cacheKey = cache ? `${ord}|${p.lesson}|${p.buffer}|${free.join(",")}` : "";
    if (cache) {
      const hit = cache.get(cacheKey);
      if (hit !== undefined) {
        if (hit) items.push(hit);
        continue;
      }
    }
    const freeSet = new Set(free);
    const fits = (s: number, k: number) => {
      for (let i = 0; i < k; i++) {
        const t = s + i * p.lesson;
        if (!freeSet.has(t) || !insideWindows(ranges, t, t + p.lesson)) return false;
      }
      return true;
    };
    const options: DayOption[] = [];
    // The day's capacity before the class is the same for every candidate start: computed once, on a sorted copy.
    const sorted = [...free].sort((a, b) => a - b);
    const bandOf = sorted.map((t) => bandIndexOf(t, p.lesson));
    const before = bandCapacity(sorted, bandOf, p.lesson, p.buffer);
    for (const k of (p.twoHourDows.has(dow) ? [1, 2] : [1]) as Array<1 | 2>) {
      const starts = sorted.filter((s) => fits(s, k));
      if (starts.length === 0) continue;
      const w = starts.map((s) => Math.max(0, before - bandCapacity(sorted, bandOf, p.lesson, p.buffer, s, s + k * p.lesson) - k));
      const min = Math.min(...w);
      options.push({ k, waste: min, starts: starts.filter((_, i) => w[i] === min) });
    }
    const item: DayItem | null = options.length > 0 ? { ord, free, options } : null;
    if (cache) cache.set(cacheKey, item);
    if (item) items.push(item);
  }
  return items;
}

// ───────────────────────── one instructor's plan ─────────────────────────

export interface PlacedClass {
  ord: number;
  startMin: number;
  /** 0-based position inside its day's block (1 = the second of two back-to-back classes). */
  inBlock: number;
}

export interface InstructorPlan {
  classes: PlacedClass[];
  endOrd: number;
  /** Total capacity destroyed beyond the ideal (lower = the instructor's calendar is used more efficiently). */
  waste: number;
  /** Days the instructor was completely free (an untouched day was opened). */
  opened: number;
  /** The earliest this instructor could finish at all (the plan may finish a little later for less waste). */
  earliestEnd: number;
  /** The earliest this instructor could hold the FIRST class (the plan may start a little later for less waste). */
  earliestFirst: number;
}

function maxFreeByDow(free: ReadonlyMap<number, readonly number[]>): Map<number, number> {
  const m = new Map<number, number>();
  for (const [ord, starts] of free) {
    const dow = dowOfOrd(ord);
    m.set(dow, Math.max(m.get(dow) ?? 0, starts.length));
  }
  return m;
}

/** Turn a chosen set of (day, block size) into placed classes, keeping one time of day wherever it costs nothing. */
function place(chosen: Array<{ item: DayItem; opt: DayOption }>, lesson: number, p: PlanInput, earliestEnd: number, earliestFirst: number): InstructorPlan {
  const maxFree = maxFreeByDow(p.free);
  const classes: PlacedClass[] = [];
  let anchor: number | null = null;
  let waste = 0;
  let opened = 0;
  for (const { item, opt } of chosen) {
    // among the equally good starts take the one nearest the learner's usual time (the first day's time), else the earliest
    // Equally good starts are not all "the earliest": learners with the same request would then all ask for the same
    // slot at the same moment. A hash of the learner and the day picks among them (stable for one learner).
    const among = (starts: number[]) => starts[spreadHash(`${p.salt ?? ""}|${item.ord}`) % starts.length];
    let start: number;
    if (anchor === null) start = among(opt.starts);
    else {
      const nearest = Math.min(...opt.starts.map((x) => Math.abs(x - anchor!)));
      start = among(opt.starts.filter((x) => Math.abs(x - anchor!) === nearest));
    }
    if (anchor === null) anchor = start;
    waste += opt.waste;
    if (item.free.length === (maxFree.get(dowOfOrd(item.ord)) ?? 0)) opened++;
    for (let i = 0; i < opt.k; i++) classes.push({ ord: item.ord, startMin: start + i * lesson, inBlock: i });
  }
  return { classes, endOrd: classes[classes.length - 1].ord, waste, opened, earliestEnd, earliestFirst };
}

type DayPick = { item: DayItem; opt: DayOption };
type Chain = { last: DayPick; previous: Chain | null; first: number; waste: number; key: string };

/** Keep a state per ending day and lesson count. A cheaper path ending on the wrong day
 * cannot overwrite one that can still connect to the next lesson. */
function chooseLessonChain(
  items: DayItem[], count: number, limit: number, latestFirst: number, preferEarly: boolean,
): DayPick[] | null {
  const byEnd = new Map<number, Array<Chain | undefined>>();
  let best: Chain | undefined;
  const better = (a: Chain, b: Chain | undefined) => !b || (preferEarly
    ? a.first < b.first || (a.first === b.first && a.key < b.key)
    : a.waste < b.waste || (a.waste === b.waste && (a.last.item.ord < b.last.item.ord ||
      (a.last.item.ord === b.last.item.ord && a.key < b.key))));
  for (const item of items) {
    if (item.ord > limit) break;
    const row: Array<Chain | undefined> = Array(count + 1);
    for (const opt of item.options) {
      for (let n = opt.k; n <= count; n++) {
        let previous: Chain | undefined;
        if (n === opt.k) {
          if (item.ord > latestFirst) continue;
        } else {
          for (let delta = 1; delta <= MAX_LEARNER_LESSON_DAY_DISTANCE; delta++) {
            const other = byEnd.get(item.ord - delta)?.[n - opt.k];
            // These prefixes would end on the same day once extended.
            if (other && (preferEarly ? better(other, previous) :
              !previous || other.waste < previous.waste || (other.waste === previous.waste && other.key < previous.key))) previous = other;
          }
          if (!previous) continue;
        }
        const candidate: Chain = {
          last: { item, opt }, previous: previous ?? null, first: previous?.first ?? item.ord,
          waste: (previous?.waste ?? 0) + opt.waste, key: `${previous?.key ?? ""}${item.ord}:${preferEarly ? 3 - opt.k : opt.k},`,
        };
        if (better(candidate, row[n])) row[n] = candidate;
      }
    }
    byEnd.set(item.ord, row);
    const complete = row[count];
    if (complete && better(complete, best)) best = complete;
    if (best && preferEarly) break; // first complete chain finishes earliest
  }
  if (!best) return null;
  const picks: DayPick[] = [];
  for (let node: Chain | null = best; node; node = node.previous) picks.push(node.last);
  return picks.reverse();
}

/** Find the earliest complete plan without exceeding the maximum gap. */
export function earliestPlan(p: PlanInput, items: DayItem[] = dayItems(p)): InstructorPlan | null {
  const picks = chooseLessonChain(items, p.classCount, p.endOrd, p.endOrd, true);
  if (!picks) return null;
  return place(picks, p.lesson, p, picks.at(-1)!.item.ord, picks[0].item.ord);
}

/** Minimise waste among complete plans meeting the cadence, start and finish limits. */
export function optimisePlan(
  p: PlanInput,
  limitOrd: number,
  earliest: { end: number; first: number },
  items: DayItem[] = dayItems(p),
  maxFirstOrd = Number.POSITIVE_INFINITY,
): InstructorPlan | null {
  const picks = chooseLessonChain(items, p.classCount, limitOrd, maxFirstOrd, false);
  return picks ? place(picks, p.lesson, p, earliest.end, earliest.first) : null;
}

/** A small stable string hash (FNV-1a), used only to spread equally good choices across instructors. */
export function spreadHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Best instructor first. Instructors whose EARLIEST start and finish are both within the tolerances of the best are
 * compared on efficiency (waste, opened days, finish); the rest follow, earliest finish first. Plans that are equal on
 * every measure are ordered by a hash of the learner and the instructor: the same learner always gets the same answer,
 * but different learners are spread over equally good instructors instead of all queueing for the lowest id.
 */
export function rankPlans(plans: ReadonlyMap<string, InstructorPlan>, toleranceDays: number, salt = "", startToleranceDays = toleranceDays): string[] {
  if (plans.size === 0) return [];
  const all = [...plans.values()];
  const bestEnd = Math.min(...all.map((p) => p.earliestEnd));
  const bestFirst = Math.min(...all.map((p) => p.earliestFirst));
  const entries = [...plans.entries()];
  const within = entries.filter(([, p]) => p.earliestEnd <= bestEnd + toleranceDays && p.earliestFirst <= bestFirst + startToleranceDays);
  const rest = entries.filter(([, p]) => !(p.earliestEnd <= bestEnd + toleranceDays && p.earliestFirst <= bestFirst + startToleranceDays));
  const tie = (a: [string, InstructorPlan], b: [string, InstructorPlan]) => {
    const ha = spreadHash(`${salt}|${a[0]}`);
    const hb = spreadHash(`${salt}|${b[0]}`);
    return ha - hb || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  };
  within.sort((a, b) => a[1].waste - b[1].waste || a[1].opened - b[1].opened || a[1].endOrd - b[1].endOrd || tie(a, b));
  rest.sort((a, b) => a[1].endOrd - b[1].endOrd || a[1].classes[0].ord - b[1].classes[0].ord || a[1].waste - b[1].waste || tie(a, b));
  return [...within, ...rest].map(([id]) => id);
}

// ───────────────────────── the scheduler ─────────────────────────

export interface LearnerProposal extends ClassProposal {
  /** Why this instructor and these slots: shown to operators and used in tests. */
  efficiency: { waste: number; opened: number; startDate: string; endDate: string; stageMonths: 1 | 2; classesPerDayMax: number };
}

export type LearnerSchedulingResult = LearnerProposal | ClassFailure;

const MESSAGES: Record<FailureReason, string> = {
  INVALID_REQUEST: "Please check the details you entered and try again.",
  ALREADY_ASSIGNED: "You already have an instructor for this course.",
  NO_INSTRUCTOR: "We don't have an instructor in your area yet.",
  NO_AVAILABILITY: "No instructor has free time within two months of your start date.",
  INSUFFICIENT_SLOTS:
    "We couldn't fit all your classes within two months of your start date in the days and times you chose. Try more days or times, or a different start date.",
  CONTENTION: "Those slots were just taken by other customers. Please try again.",
  CONFIRM_FAILED: "We couldn't confirm your slots in time. Please try again.",
};

function failure(reason: FailureReason, detail: Record<string, string | number> = {}, userMessage?: string): ClassFailure {
  return { ok: false, reason, detail, retryable: reason === "CONTENTION" || reason === "CONFIRM_FAILED", userMessage: userMessage ?? MESSAGES[reason] };
}

export class LearnerWindowScheduler {
  private readonly repo: ClassSchedulerRepo;
  private readonly cfg: LearnerSchedulerConfig;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    repo: ClassSchedulerRepo,
    cfg: LearnerSchedulerConfig = DEFAULT_LEARNER_SCHEDULER_CONFIG,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.sleep = sleep;
    this.repo = repo;
    this.cfg = validateLearnerSchedulerConfig({ ...cfg });
  }

  /** Best instructor + the full plan, HELD. A failure (the `false` answer) never leaves anything held. */
  async propose(req: LearnerRequest): Promise<LearnerSchedulingResult> {
    const cfg = this.cfg;
    if (!req.customerId || !req.courseId) return failure("INVALID_REQUEST", { why: "customerId and courseId are required" });
    let startOrd: number;
    try {
      startOrd = isoToOrd(req.prefs.startDate);
    } catch {
      return failure("INVALID_REQUEST", { why: "start must be a valid ISO date" });
    }
    const windows = windowsByDay(req.prefs);
    if (windows.size === 0) return failure("INVALID_REQUEST", { why: "no comfortable day or time was given" });

    // H2: one instructor per learner per course. A learner who already has one for this course is not scheduled again.
    const existing = await this.repo.activeAssignment(req.customerId, req.courseId);
    if (existing) return failure("ALREADY_ASSIGNED", { instructorId: existing });
    await this.repo.releaseCustomerHolds(req.customerId, req.courseId); // re-proposals never fight themselves

    const cands = [...new Set(await this.repo.instructorsFor(req.geo))].sort();
    if (cands.length === 0) return failure("NO_INSTRUCTOR");

    // H7: nothing is ever read or placed beyond two months from the start date.
    const lastOrd = stageEndOrd(req.prefs.startDate, STAGE_MONTHS[STAGE_MONTHS.length - 1]);
    // H5: one class a day. The two-hour answer is not asked any more, so whatever arrives is ignored.
    const twoHour = new Set<number>();
    let lesson = 60;
    let holdAttempts = 0;
    let contention = false;

    // Availability is read lazily: the first month only, and the second month only if the first cannot hold the course.
    // (Most learners are scheduled in month one, so most requests read half as much.) One batched read per range; the
    // whole thing is re-read once if a hold is refused without saying why.
    let free = new Map<string, Map<number, number[]>>();
    let loadedTo = startOrd - 1;
    // instructor -> day -> start -> slot id. Nested maps, no string key per slot (a request handles thousands of slots).
    const slotIds = new Map<string, Map<number, Map<number, string>>>();
    const readRange = async (fromOrd: number, toOrd: number, fresh = false) => {
      if (fromOrd > toOrd) return;
      const fetched = await this.repo.freeSlots(cands, ordToIso(fromOrd), ordToIso(toOrd), fresh ? { fresh: true } : undefined);
      for (const id of cands) {
        const perDay = free.get(id) ?? new Map<number, number[]>();
        const idsPerDay = slotIds.get(id) ?? new Map<number, Map<number, string>>();
        slotIds.set(id, idsPerDay);
        const touched = new Set<number>();
        for (const slot of fetched[id] ?? []) {
          if (slot.instructorId !== id) continue;
          if (!(Number.isInteger(slot.startMin) && Number.isInteger(slot.endMin) && slot.startMin >= 0 && slot.endMin > slot.startMin && slot.endMin <= 1440)) continue;
          let ord: number;
          try {
            ord = isoToOrd(slot.day);
          } catch {
            continue;
          }
          if (ord < fromOrd || ord > toOrd) continue; // defensive: the repository is not trusted blindly
          lesson = slot.endMin - slot.startMin;
          let byStart = idsPerDay.get(ord);
          if (!byStart) {
            byStart = new Map();
            idsPerDay.set(ord, byStart);
          }
          if (byStart.has(slot.startMin)) continue; // the same start twice
          byStart.set(slot.startMin, slot.slotId);
          let list = perDay.get(ord);
          if (!list) {
            list = [];
            perDay.set(ord, list);
          }
          list.push(slot.startMin);
          touched.add(ord);
        }
        for (const ord of touched) perDay.get(ord)!.sort((x, y) => x - y);
        free.set(id, perDay);
      }
      loadedTo = Math.max(loadedTo, toOrd);
    };
    const ensureLoaded = (toOrd: number) => readRange(loadedTo + 1, Math.min(toOrd, lastOrd));
    const reloadAll = async () => {
      const upTo = loadedTo;
      free = new Map();
      slotIds.clear();
      loadedTo = startOrd - 1;
      await readRange(startOrd, upTo, true); // fresh: the repository must go back to the live calendar
    };

    const dayCache = new Map<string, DayItem | null>(); // per request: see dayItems
    const inputFor = (id: string, endOrd: number): PlanInput => ({
      free: free.get(id) ?? new Map(),
      windows,
      twoHourDows: twoHour,
      startOrd,
      endOrd,
      classCount: cfg.classCount,
      lesson,
      buffer: cfg.bufferMinutes,
      salt: req.customerId,
    });

    /** Every instructor's best plan inside the stage, or an empty map when none can take the whole course. */
    const planStage = (endOrd: number): Map<string, InstructorPlan> => {
      const earliest = new Map<string, { input: PlanInput; items: DayItem[]; plan: InstructorPlan }>();
      for (const id of cands) {
        const input = inputFor(id, endOrd);
        const items = dayItems(input, dayCache);
        const plan = earliestPlan(input, items);
        if (plan) earliest.set(id, { input, items, plan });
      }
      const out = new Map<string, InstructorPlan>();
      if (earliest.size === 0) return out;
      const bestEnd = Math.min(...[...earliest.values()].map((e) => e.plan.endOrd));
      for (const [id, e] of earliest) {
        // Only instructors who can finish within the tolerance of the best are optimised for waste; the date the
        // learner gives up is bounded by `bestEnd + tolerance`, never compounded.
        const optimised = e.plan.endOrd <= bestEnd + cfg.completionToleranceDays
          ? optimisePlan(
              e.input,
              Math.min(endOrd, bestEnd + cfg.completionToleranceDays),
              { end: e.plan.endOrd, first: e.plan.earliestFirst },
              e.items,
              e.plan.earliestFirst + cfg.startToleranceDays,
            )
          : null;
        out.set(id, optimised ?? e.plan);
      }
      return out;
    };

    let refreshed = false;
    let refusals = 0;
    const attempts = new Map<string, number>();
    for (const months of STAGE_MONTHS) {
      const endOrd = stageEndOrd(req.prefs.startDate, months);
      await ensureLoaded(endOrd); // month two is only read when month one has failed
      for (;;) {
        const plans = planStage(endOrd);
        const order = rankPlans(plans, cfg.completionToleranceDays, req.customerId, cfg.startToleranceDays).filter((id) => (attempts.get(`${months}|${id}`) ?? 0) < cfg.maxHoldRetries);
        if (order.length === 0) break; // nothing fits in this stage: the next one (or false)
        if (holdAttempts >= cfg.maxTotalHoldAttempts) break;
        const iid = order[0];
        const plan = plans.get(iid)!;
        const ids = plan.classes.map((c) => slotIds.get(iid)!.get(c.ord)!.get(c.startMin)!);
        holdAttempts++;
        const res = await this.repo.placeHolds({
          slotIds: ids,
          customerId: req.customerId,
          courseId: req.courseId,
          ttlSeconds: cfg.holdTtlSeconds,
          idempotencyKey: `${req.requestId ?? ""}|${ids.join(",")}`,
        });
        if (res.ok && res.holdId) {
          const monthOneEnd = stageEndOrd(req.prefs.startDate, 1);
          const classes: ClassAssignment[] = plan.classes.map((c, idx) => ({
            classNo: idx + 1,
            slot: { slotId: ids[idx], instructorId: iid, day: ordToIso(c.ord), startMin: c.startMin, endMin: c.startMin + lesson } satisfies ClassSlot,
            rank: 1,
            breached: false,
            monthOffset: c.ord > monthOneEnd ? 1 : 0,
          }));
          const perDay = new Map<number, number>();
          for (const c of plan.classes) perDay.set(c.ord, (perDay.get(c.ord) ?? 0) + 1);
          return {
            ok: true,
            instructorId: iid,
            holdId: res.holdId,
            expiresAt: res.expiresAt ?? null,
            stage: STAGE_LABEL[months],
            score: -plan.waste,
            classes,
            confirmed: false,
            breachCount: 0,
            nextMonthCount: classes.filter((c) => c.monthOffset === 1).length,
            efficiency: {
              waste: plan.waste,
              opened: plan.opened,
              startDate: ordToIso(plan.classes[0].ord),
              endDate: ordToIso(plan.endOrd),
              stageMonths: months,
              classesPerDayMax: Math.max(...perDay.values()),
            },
          };
        }

        // Hold refused: someone took some of these slots. Drop them and plan again on what is left (the stage may
        // now be impossible, in which case the next stage is tried).
        contention = true;
        refusals++;
        if (cfg.retryJitterMs > 0) await this.sleep(Math.random() * cfg.retryJitterMs * Math.min(refusals, 5));
        const key = `${months}|${iid}`;
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        const lost = res.lostSlotIds ?? [];
        if (lost.length === 0) {
          if (!refreshed) {
            refreshed = true;
            await reloadAll(); // the data may be stale: re-read once
            continue;
          }
          attempts.set(key, cfg.maxHoldRetries); // an unexplained refusal is never looped on
          continue;
        }
        // Fresh data first (other learners are changing the calendar right now), then drop what was reported lost.
        if (cfg.refreshAfterRefusal) await reloadAll();
        // (A refusal is rare, so finding the lost slots by scanning is cheaper than indexing every slot up front.)
        const lostSet = new Set(lost);
        for (const [instructor, perDayIds] of slotIds) {
          for (const [ord, byStart] of perDayIds) {
            for (const [start, slotId] of byStart) {
              if (!lostSet.has(slotId)) continue;
              const day = free.get(instructor)?.get(ord);
              if (day) free.get(instructor)!.set(ord, day.filter((m) => m !== start));
            }
          }
        }
      }
    }

    return this.failureFor(contention, free, windows, startOrd, req.prefs.startDate, lesson, twoHour, cands);
  }

  /** propose + confirm in one call (the funnel confirms the hold in create-booking instead). */
  async book(req: LearnerRequest, confirmAttempts = 2): Promise<LearnerSchedulingResult> {
    for (let i = 0; i < confirmAttempts; i++) {
      const out = await this.propose(req);
      if (!out.ok) return out;
      if (await this.repo.confirmHold(out.holdId)) return { ...out, confirmed: true };
      await this.repo.releaseHold(out.holdId);
    }
    return failure("CONFIRM_FAILED");
  }

  /** The `false` answer, with the reason. */
  private failureFor(
    contention: boolean,
    free: Map<string, Map<number, number[]>>,
    windows: DayWindows,
    startOrd: number,
    startIso: string,
    lesson: number,
    twoHour: Set<number>,
    cands: string[],
  ): ClassFailure {
    if (contention) return failure("CONTENTION");
    const anySlot = [...free.values()].some((perDay) => [...perDay.values()].some((l) => l.length > 0));
    if (!anySlot) return failure("NO_AVAILABILITY");
    // How close did the best instructor get? (days with a usable slot inside the learner's windows, per stage)
    const ends = STAGE_MONTHS.map((m) => stageEndOrd(startIso, m));
    const best = [0, 0];
    let bestCadence = 0;
    for (const id of cands) {
      const days = [0, 0];
      let last = -Infinity;
      let streak = 0;
      for (const [ord, list] of [...(free.get(id) ?? [])].sort(([a], [b]) => a - b)) {
        const ranges = windows.get(dowOfOrd(ord));
        if (ord < startOrd || ord > ends[1] || !list.some((s) => insideWindows(ranges, s, s + lesson))) continue;
        for (let i = 0; i < ends.length; i++) if (ord <= ends[i]) days[i]++;
        streak = ord - last <= MAX_LEARNER_LESSON_DAY_DISTANCE ? streak + 1 : 1;
        bestCadence = Math.max(bestCadence, streak);
        last = ord;
      }
      for (let i = 0; i < best.length; i++) best[i] = Math.max(best[i], days[i]);
    }
    const need = this.cfg.classCount;
    const have = bestCadence;
    const message =
      have === 0
        ? `We couldn't schedule your ${need} classes: none of the days and times you chose is free with any instructor within two months of your start date. Try more days or times, or a later start date.`
        : `We couldn't schedule all ${need} classes within two months of your start date: we schedule one class a day with at most one day off between lessons. With your selected times, an instructor can fit at most ${have} ${have === 1 ? "class" : "classes"} at that pace. Try more days or times, or a later start date.`;
    return failure(
      "INSUFFICIENT_SLOTS",
      {
        required: need,
        bestDaysInYourWindowsMonth1: best[0],
        bestDaysInYourWindowsMonth2: best[1],
        bestCadencedLessonCount: have,
        shortBy: Math.max(0, need - have),
      },
      message,
    );
  }
}
