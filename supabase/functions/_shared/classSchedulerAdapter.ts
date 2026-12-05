// Adapter between the funnel's real availability/hold data and the class scheduler
// (`classScheduler.ts`). Pure: no Deno or database imports. The edge function supplies small
// functions (free grid, hold RPC, assignment lookup); this module turns them into a
// `ClassSchedulerRepo` and maps the result back to the plan shape the booking flow already uses.
//
// Why an adapter: the scheduler is storage-agnostic and async; the funnel already has an atomic
// soft-hold RPC (one hold per whole plan, gist exclusion constraint, travel-gap buffers) and a free
// grid built by `availability.ts`. Nothing here re-implements either of those.

import {
  ClassScheduler,
  DEFAULT_CLASS_SCHEDULER_CONFIG,
  type ClassFailure,
  type ClassProposal,
  type ClassRequest,
  type ClassSchedulerConfig,
  type ClassSchedulerRepo,
  type ClassSlot,
  type HoldRequest,
  type HoldResult,
  type TimeBand,
} from "./classScheduler.ts";
import { DEFAULT_LEARNER_SCHEDULER_CONFIG, LearnerWindowScheduler, type LearnerSchedulerConfig } from "./learnerWindowScheduler.ts";
import type { LearnerPrefs } from "./learnerWindows.ts";
import { minutesToTime, timeToMinutes } from "./validation.ts";

// ───────────────────────── slot ids ─────────────────────────

/** A slot id carries everything needed to rebuild the lesson: `<instructor>|<YYYY-MM-DD>|<HH:MM>`. */
export function encodeSlotId(instructorId: string, date: string, startMinute: number): string {
  return `${instructorId}|${date}|${minutesToTime(startMinute)}`;
}

export function decodeSlotId(
  slotId: string,
): { instructorId: string; date: string; startMinute: number } | null {
  const parts = String(slotId).split("|");
  if (parts.length !== 3) return null;
  const [instructorId, date, time] = parts;
  const startMinute = timeToMinutes(time);
  if (!instructorId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(startMinute)) return null;
  return { instructorId, date, startMinute };
}

// ───────────────────────── preference bands ─────────────────────────

/**
 * The customer picks start times ("10:00"). Each becomes a band exactly one slot long, so full
 * containment matches only the slot that starts at that time (spec §6.2: build the bands from the slot grid).
 */
export function bandsFromPreferredStarts(
  startMinutes: readonly number[],
  slotDurationMinutes: number,
): TimeBand[] {
  return startMinutes.map((m) => ({ startMin: m, endMin: m + slotDurationMinutes }));
}

// ───────────────────────── repository ─────────────────────────

export interface HeldPlan {
  holdGroup: string;
  expiresAt: string;
  holdMinutes: number;
}

export type HoldAttempt =
  | { ok: true; hold: HeldPlan }
  | { ok: false; message: string };

export interface PlanLessonInput {
  lesson: number;
  date: string;
  start_time: string;
  end_time: string;
}

export interface FunnelRepoDeps {
  /** Instructors eligible for the learner's location (already area/radius/gender filtered). */
  instructorIds: string[];
  /** Free grid start minutes for an instructor on a date (empty when none). */
  freeStarts: (instructorId: string, date: string) => number[];
  /** The window the scheduler may use. Nothing outside it is ever offered (availability is only read inside it). */
  windowFrom: string;
  windowTo: string;
  /**
   * Called before a date range is read, so availability beyond what is already loaded can be fetched on
   * demand (the next month is only loaded when a later stage needs it). Optional.
   */
  prepare?: (fromIso: string, toIso: string) => Promise<void>;
  slotDurationMinutes: number;
  /** Instructor already assigned to this customer for the course, or null. */
  assignedInstructor: () => Promise<string | null>;
  /** Release this session's active holds. */
  releaseOwnHolds: () => Promise<void>;
  /** Atomically hold one whole plan (the soft-hold RPC). */
  placeHold: (instructorId: string, lessons: PlanLessonInput[]) => Promise<HoldAttempt>;
  /**
   * After a refused hold: which of these slot ids are still free on fresh data. Slots missing from
   * the answer are reported as lost. Optional; without it a refused plan reports no lost slots and
   * the scheduler moves on to the next instructor.
   */
  stillFree?: (slotIds: string[]) => Promise<Set<string>>;
  /**
   * Re-read every instructor's calendar (and other customers' live holds) from the database and rebuild the grid that
   * `freeStarts` serves. Called when the scheduler asks for fresh data after a refused hold, so a retry plans on what the
   * other customers have done in the meantime. Optional; without it the grid stays as it was loaded.
   */
  refresh?: () => Promise<void>;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function datesBetween(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  const from = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10));
  const to = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10));
  for (let t = from; t <= to; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export interface FunnelRepoHandle {
  repo: ClassSchedulerRepo;
  /** The hold details of the last successful placeHolds (the soft-hold payload). */
  lastHold: () => HeldPlan | null;
}

export function createFunnelRepo(deps: FunnelRepoDeps): FunnelRepoHandle {
  let held: HeldPlan | null = null;
  const duration = deps.slotDurationMinutes;

  const repo: ClassSchedulerRepo = {
    async instructorsFor() {
      return [...deps.instructorIds];
    },

    async freeSlots(ids, startIso, endIso, opts) {
      if (opts?.fresh && deps.refresh) await deps.refresh();
      const out: Record<string, ClassSlot[]> = {};
      if (!ISO.test(startIso) || !ISO.test(endIso)) return out;
      // Clamp to the bookable window: availability beyond it was never read, so it must not look free.
      const from = startIso > deps.windowFrom ? startIso : deps.windowFrom;
      const to = endIso < deps.windowTo ? endIso : deps.windowTo;
      if (from > to) return Object.fromEntries(ids.map((id) => [id, []]));
      if (deps.prepare) await deps.prepare(from, to);
      const dates = datesBetween(from, to);
      for (const id of ids) {
        const slots: ClassSlot[] = [];
        for (const date of dates) {
          for (const start of deps.freeStarts(id, date)) {
            slots.push({
              slotId: encodeSlotId(id, date, start),
              instructorId: id,
              day: date,
              startMin: start,
              endMin: start + duration,
            });
          }
        }
        out[id] = slots;
      }
      return out;
    },

    activeAssignment: () => deps.assignedInstructor(),

    releaseCustomerHolds: () => deps.releaseOwnHolds(),

    async placeHolds(req: HoldRequest): Promise<HoldResult> {
      const decoded = req.slotIds.map(decodeSlotId);
      if (decoded.some((d) => d === null) || decoded.length === 0) {
        return { ok: false, lostSlotIds: [] };
      }
      const rows = decoded as NonNullable<(typeof decoded)[number]>[];
      const instructorId = rows[0].instructorId;
      if (rows.some((r) => r.instructorId !== instructorId)) return { ok: false, lostSlotIds: [] };

      const lessons: PlanLessonInput[] = [...rows]
        .sort((a, b) => (a.date === b.date ? a.startMinute - b.startMinute : a.date < b.date ? -1 : 1))
        .map((r, i) => ({
          lesson: i + 1,
          date: r.date,
          start_time: minutesToTime(r.startMinute),
          end_time: minutesToTime(r.startMinute + duration),
        }));

      const attempt = await deps.placeHold(instructorId, lessons);
      if (attempt.ok) {
        held = attempt.hold;
        return { ok: true, holdId: attempt.hold.holdGroup, expiresAt: attempt.hold.expiresAt };
      }
      let lost: string[] = [];
      if (deps.stillFree) {
        const free = await deps.stillFree(req.slotIds);
        lost = req.slotIds.filter((id) => !free.has(id));
      }
      return { ok: false, lostSlotIds: lost };
    },

    // The hold becomes a booking in create-booking (which re-validates everything). The scheduler's
    // own confirm/book path is not used by the funnel, so confirm only reports the hold exists.
    async confirmHold() {
      return held !== null;
    },

    async releaseHold() {
      await deps.releaseOwnHolds();
      held = null;
    },
  };

  return { repo, lastHold: () => held };
}

// ───────────────────────── result mapping ─────────────────────────

export interface SchedulerClassPublic {
  lesson: number;
  rank: number;
  breached: boolean;
  monthOffset: number;
}

export interface MappedProposal {
  instructorId: string;
  stage: string;
  holdGroup: string;
  expiresAt: string | null;
  lessons: Array<PlanLessonInput & { day: string }>;
  classes: SchedulerClassPublic[];
  breachCount: number;
  nextMonthCount: number;
}

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function weekdayLower(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return DAY_NAMES[d.getUTCDay()];
}

/** Maps a proposal onto the lesson shape the rest of the booking flow already uses. */
export function proposalToPlan(p: ClassProposal): MappedProposal {
  const lessons = p.classes.map((c) => ({
    lesson: c.classNo,
    date: c.slot.day,
    day: weekdayLower(c.slot.day),
    start_time: minutesToTime(c.slot.startMin),
    end_time: minutesToTime(c.slot.endMin),
  }));
  return {
    instructorId: p.instructorId,
    stage: p.stage,
    holdGroup: p.holdId,
    expiresAt: p.expiresAt,
    lessons,
    classes: p.classes.map((c) => ({
      lesson: c.classNo,
      rank: c.rank,
      breached: c.breached,
      monthOffset: c.monthOffset,
    })),
    breachCount: p.breachCount,
    nextMonthCount: p.nextMonthCount,
  };
}

// ───────────────────────── one call for the handlers ─────────────────────────

export interface SchedulePlanInput {
  deps: FunnelRepoDeps;
  customerId: string;
  courseId: string;
  geo: unknown;
  startDate: string;
  preferredStartMinutes: number[];
  totalLessons: number;
  holdTtlSeconds: number;
  config?: Partial<ClassSchedulerConfig>;
}

export type SchedulePlanOutcome =
  | { ok: true; plan: MappedProposal; hold: HeldPlan }
  | { ok: false; failure: ClassFailure };

/** Runs the scheduler end to end (instructor choice + plan + hold) for one request. */
export async function schedulePlan(input: SchedulePlanInput): Promise<SchedulePlanOutcome> {
  const handle = createFunnelRepo(input.deps);
  const scheduler = new ClassScheduler(handle.repo, {
    ...DEFAULT_CLASS_SCHEDULER_CONFIG,
    ...input.config,
    classCount: input.totalLessons,
    holdTtlSeconds: input.holdTtlSeconds,
  });
  const request: ClassRequest = {
    customerId: input.customerId,
    courseId: input.courseId,
    geo: input.geo,
    prefs: bandsFromPreferredStarts(input.preferredStartMinutes, input.deps.slotDurationMinutes),
    start: input.startDate,
  };
  const out = await scheduler.propose(request);
  if (!out.ok) return { ok: false, failure: out };
  const hold = handle.lastHold();
  if (!hold) {
    // A proposal always follows a successful hold; reaching this is a bug, never a silent success.
    throw new Error("class scheduler returned a proposal without a hold");
  }
  return { ok: true, plan: proposalToPlan(out), hold };
}

export interface LearnerPlanInput {
  deps: FunnelRepoDeps;
  customerId: string;
  courseId: string;
  geo: unknown;
  prefs: LearnerPrefs;
  totalLessons: number;
  holdTtlSeconds: number;
  config?: Partial<LearnerSchedulerConfig>;
}

/**
 * The learner-preference scheduler ("learner_v3"): the learner's start date, comfortable 3-hour windows and two-hour
 * days decide the instructor and every class. Same repository, same soft-hold, same result shape as `schedulePlan`.
 */
export async function schedulePlanLearner(input: LearnerPlanInput): Promise<SchedulePlanOutcome> {
  const handle = createFunnelRepo(input.deps);
  const scheduler = new LearnerWindowScheduler(handle.repo, {
    ...DEFAULT_LEARNER_SCHEDULER_CONFIG,
    ...input.config,
    classCount: input.totalLessons,
    holdTtlSeconds: input.holdTtlSeconds,
  });
  const out = await scheduler.propose({ customerId: input.customerId, courseId: input.courseId, geo: input.geo, prefs: input.prefs });
  if (!out.ok) return { ok: false, failure: out };
  const hold = handle.lastHold();
  if (!hold) throw new Error("learner scheduler returned a proposal without a hold");
  return { ok: true, plan: proposalToPlan(out), hold };
}

// ───────────────────────── customer notice ─────────────────────────

/**
 * What to tell the customer when a fallback stage was used. No consent step: the schedule is held as
 * is, and this notice explains it (spec §3). Returns null for the normal case (stage 1).
 */
export function describeStageNotice(
  stage: string,
  breachCount: number,
  nextMonthCount: number,
  total: number,
): string | null {
  const nextMonth = nextMonthCount === 1 ? "1 class falls" : `${nextMonthCount} classes fall`;
  const outside = breachCount === 1 ? "1 class is" : `${breachCount} classes are`;
  switch (stage) {
    case "cur-breach":
      return `We couldn't fit all ${total} classes in your preferred times, so ${outside} outside them. This keeps your whole course within the first month.`;
    case "ext-strict":
      return `To keep all your classes in your preferred times, ${nextMonth} in the following month.`;
    case "ext-breach":
      return `We couldn't fit your course into your preferred times in the first month. ${nextMonth} in the following month and ${outside} outside your preferred times.`;
    case "within-2-months":
      return `We couldn't fit all ${total} classes within a month of your start date in the days and times you chose, so your course runs into the second month (${nextMonth} then).`;
    default:
      return null;
  }
}
