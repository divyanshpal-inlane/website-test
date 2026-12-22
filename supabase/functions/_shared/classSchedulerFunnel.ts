// Runs the class scheduler against the funnel's real data. Used by get-booking-slots when the client
// asks for `scheduler: "class_v2"`. The scheduler picks the instructor AND the plan AND holds it; the
// hold (booking_slot_holds) is then the plan create-booking converts.
//
// Look-ahead: the customer's date picker stays at `booking_flow.booking_days_ahead` (14 days in production),
// but the scheduler may look further so the spec's "first month" and "next month" stages mean something.
// `class_scheduler.horizon_days` (default 75) is how far from tomorrow it may read. Availability beyond the
// picker window is loaded lazily, only when a stage asks for it.

import {
  buildInstructorFreeGrid,
  areaEligibleInstructors,
  isInstructorActive,
  type AvailabilityInput,
  type InstructorLike,
  type ScheduleBlock,
} from "./availability.ts";
import { findAssignedInstructor } from "./assignedInstructor.ts";
import { INSTRUCTOR_CALENDAR_COLUMNS, instructorCalendarBlocks } from "./instructorCalendar.ts";
import { schedulePlan, schedulePlanLearner, decodeSlotId, type FunnelRepoDeps, type SchedulePlanOutcome } from "./classSchedulerAdapter.ts";
import { fetchAllScheduleWindow, type ScheduleWindowRow } from "./queries.ts";
import {
  checkHoldForConversion,
  createSoftHold,
  fetchHoldRows,
  fetchLiveSoftHolds,
  releaseSoftHolds,
  softHoldsToBlocks,
} from "./slotHolds.ts";
import { addMonthsIso } from "./classScheduler.ts";
import { windowsByDay, type DayWindows, type LearnerPrefs } from "./learnerWindows.ts";
import { applyEdit, editCandidates, lastAllowedDate, type EditCandidate, type EditableLesson } from "./learnerPlanEdit.ts";
import { addDaysISO, timeToMinutes } from "./validation.ts";

export const DEFAULT_HORIZON_DAYS = 75;
export const MAX_HORIZON_DAYS = 120;

export interface ClassSchedulerSettings {
  /** Kill switch: false = the old planner answers. */
  enabled: boolean;
  /** How many days from tomorrow the scheduler may read (never less than the date picker's window). */
  horizonDays: number;
}

/** `app_settings.class_scheduler`: `{"enabled": true, "horizon_days": 75}`. Absent row = enabled, default horizon. */
export function readClassSchedulerSettings(value: unknown, bookingDaysAhead: number): ClassSchedulerSettings {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const raw = Number(v.horizon_days);
  const horizon = Number.isInteger(raw) && raw >= 1 && raw <= MAX_HORIZON_DAYS ? raw : DEFAULT_HORIZON_DAYS;
  return { enabled: v.enabled !== false, horizonDays: Math.max(horizon, bookingDaysAhead) };
}

/** Kept for callers that only need the switch. */
export function readClassSchedulerEnabled(value: unknown): boolean {
  return readClassSchedulerSettings(value, 1).enabled;
}

export function scheduleRowToBlock(
  r: Pick<ScheduleWindowRow, "instructor_id" | "date" | "start_time" | "end_time" | "status" | "booking_id" | "booking">,
): ScheduleBlock {
  return {
    instructorId: String(r.instructor_id),
    date: String(r.date),
    startMinute: timeToMinutes(String(r.start_time)),
    endMinute: timeToMinutes(String(r.end_time)),
    status: String(r.status),
    bookingCreatedAt: r.booking?.created_at ?? null,
    ownerBookingId: r.booking_id == null ? null : String(r.booking_id),
  };
}

export type HeldWindow = { ok: true; days: number } | { ok: false };

/**
 * How many days (from tomorrow) the booking window must cover for a held plan. A plan inside the customer's
 * date picker keeps the picker window; a plan that runs past it stretches the window to its last lesson, but
 * never beyond the scheduler's horizon (a held plan outside the horizon cannot be genuine).
 */
export function windowDaysForHeldPlan(a: {
  dateFrom: string;
  dateTo: string;
  bookingDaysAhead: number;
  horizonDays: number;
  heldDates: string[];
}): HeldWindow {
  const last = [...a.heldDates].sort().at(-1);
  if (!last || last <= a.dateTo) return { ok: true, days: a.bookingDaysAhead };
  const horizonLast = addDaysISO(a.dateFrom, a.horizonDays - 1);
  if (last > horizonLast) return { ok: false };
  const days = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${a.dateFrom}T00:00:00Z`)) / 86_400_000) + 1;
  return { ok: true, days };
}

function datesBetween(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  for (let d = fromIso; d <= toIso; d = addDaysISO(d, 1)) out.push(d);
  return out;
}

export interface FunnelPlanArgs {
  // deno-lint-ignore no-explicit-any
  client: any;
  /** Availability for the customer's picker window (dateFrom..dateTo) is already in `engineInput`. */
  engineInput: AvailabilityInput;
  sessionId: string;
  leadId: string;
  courseId: string;
  totalLessons: number;
  startDate: string;
  preferredMinutes: number[];
  /** The customer's date picker window. */
  dateFrom: string;
  dateTo: string;
  /** How far the scheduler may look (>= dateTo). Beyond dateTo it is loaded on demand. */
  horizonTo?: string;
  holdMinutes: number;
  geo?: unknown;
  /** The learner's onboarding preferences. When present the learner-preference scheduler ("learner_v3") is used. */
  learner?: LearnerPrefs;
}

/** Minutes an instructor keeps clear between two different bookings in the learner-preference scheduler. */
export const LEARNER_BUFFER_MINUTES = 30;

export async function planWithClassScheduler(args: FunnelPlanArgs): Promise<SchedulePlanOutcome> {
  const { client } = args;
  // The learner-preference scheduler guarantees a 30-minute buffer between classes of different bookings, whatever
  // the booking system's own (smaller) gap is: it reads availability built with at least that gap.
  const engineInput: AvailabilityInput = args.learner
    ? { ...args.engineInput, gapMinutes: Math.max(args.engineInput.gapMinutes ?? 0, LEARNER_BUFFER_MINUTES) }
    : args.engineInput;
  const eligible: InstructorLike[] = areaEligibleInstructors(engineInput);
  const eligibleIds = eligible.map((i) => String(i.id));
  let currentInstructors = eligible;
  const grid = buildInstructorFreeGrid(engineInput, currentInstructors);
  const horizonTo = args.horizonTo && args.horizonTo > args.dateTo ? args.horizonTo : args.dateTo;
  let loadedTo = args.dateTo;

  /** Schedule rows + other customers' live holds for a range, as engine blocks. */
  const loadBlocks = async (fromIso: string, toIso: string, instructorIds: string[]): Promise<ScheduleBlock[]> => {
    const [rows, holds] = await Promise.all([
      fetchAllScheduleWindow(client, fromIso, toIso, instructorIds),
      fetchLiveSoftHolds(client, fromIso, toIso, args.sessionId),
    ]);
    return [...(rows || []).map((r) => scheduleRowToBlock(r)), ...softHoldsToBlocks(holds)];
  };

  // Lazy extension: read beyond the picker window only when a stage asks for it.
  const prepare = async (_fromIso: string, toIso: string): Promise<void> => {
    if (toIso <= loadedTo) return;
    const extFrom = addDaysISO(loadedTo, 1);
    const extTo = toIso > horizonTo ? horizonTo : toIso;
    if (extFrom > extTo) return;
    const blocks = await loadBlocks(extFrom, extTo, eligibleIds);
    const extGrid = buildInstructorFreeGrid({ ...engineInput, blocks, dates: datesBetween(extFrom, extTo) }, currentInstructors);
    for (const [id, perDate] of extGrid) {
      const merged = grid.get(id) ?? new Map<string, number[]>();
      for (const [date, starts] of perDate) merged.set(date, starts);
      grid.set(id, merged);
    }
    loadedTo = extTo;
  };

  // The initial roster can be stale when the final hold guard refuses a newly blocked lesson.
  // Refresh calendars as well as occupancy; otherwise retries can keep proposing the same plan.
  const refreshCalendars = async (ids: string[]): Promise<InstructorLike[]> => {
    if (!ids.length) return [];
    const { data, error } = await client.from("Instructor")
      .select(`id_instructor, enabled, status, ${INSTRUCTOR_CALENDAR_COLUMNS}`).in("id_instructor", ids);
    if (error) throw error;
    const current = new Map<string, Record<string, unknown>>((data ?? []).map((row: Record<string, unknown>) => [String(row.id_instructor), row]));
    return eligible.flatMap((instructor) => {
      const row = current.get(instructor.id);
      if (!row) return [];
      const fresh = {
        ...instructor,
        enabled: row.enabled == null ? null : Boolean(row.enabled),
        status: row.status == null ? null : String(row.status),
        unavailability: instructorCalendarBlocks(row),
      };
      return isInstructorActive(fresh) ? [fresh] : [];
    });
  };

  // After a refused hold: which of these slots are still free on FRESH data (any date, not just the picker window).
  const readFreshFree = async (slotIds: string[]): Promise<Set<string>> => {
    const decoded = slotIds.map((s) => decodeSlotId(s)).filter((d): d is NonNullable<typeof d> => d !== null);
    if (decoded.length === 0) return new Set();
    const dates = decoded.map((d) => d.date).sort();
    const instructorIds = [...new Set(decoded.map((d) => d.instructorId))];
    const [blocks, freshInstructors] = await Promise.all([
      loadBlocks(dates[0], dates[dates.length - 1], instructorIds), refreshCalendars(instructorIds),
    ]);
    const freshGrid = buildInstructorFreeGrid(
      { ...engineInput, blocks, dates: datesBetween(dates[0], dates[dates.length - 1]) },
      freshInstructors,
    );
    const free = new Set<string>();
    for (const id of slotIds) {
      const d = decodeSlotId(id);
      if (d && freshGrid.get(d.instructorId)?.get(d.date)?.includes(d.startMinute)) free.add(id);
    }
    return free;
  };

  // Rebuild the whole loaded grid from the database (after a refused hold other customers have changed it).
  const refresh = async (): Promise<void> => {
    const [blocks, freshInstructors] = await Promise.all([
      loadBlocks(args.dateFrom, loadedTo, eligibleIds), refreshCalendars(eligibleIds),
    ]);
    currentInstructors = freshInstructors;
    const fresh = buildInstructorFreeGrid({ ...engineInput, blocks, dates: datesBetween(args.dateFrom, loadedTo) }, freshInstructors);
    grid.clear();
    for (const [id, perDate] of fresh) grid.set(id, perDate);
  };

  const deps: FunnelRepoDeps = {
      instructorIds: eligibleIds,
      freeStarts: (id, date) => grid.get(id)?.get(date) ?? [],
      windowFrom: args.dateFrom,
      windowTo: horizonTo,
      prepare,
      slotDurationMinutes: Math.floor(engineInput.slotConfig.slotDurationMinutes),
      assignedInstructor: () => findAssignedInstructor(client, args.leadId, args.courseId),
      releaseOwnHolds: async () => {
        await releaseSoftHolds(client, args.sessionId);
      },
      placeHold: async (instructorId, lessons) => {
        const held = await createSoftHold(client, {
          holdGroup: crypto.randomUUID(),
          sessionId: args.sessionId,
          leadId: args.leadId,
          courseId: args.courseId,
          instructorId,
          lessons,
        });
        return held.ok
          ? { ok: true, hold: { holdGroup: held.holdGroup, expiresAt: held.expiresAt, holdMinutes: held.holdMinutes } }
          : { ok: false, message: held.message };
      },
      stillFree: readFreshFree,
      refresh,
  };

  if (args.learner) {
    return await schedulePlanLearner({
      deps,
      customerId: args.sessionId,
      courseId: args.courseId,
      geo: args.geo ?? null,
      prefs: args.learner,
      totalLessons: args.totalLessons,
      holdTtlSeconds: Math.max(1, Math.round(args.holdMinutes * 60)),
      config: { bufferMinutes: LEARNER_BUFFER_MINUTES },
    });
  }

  return await schedulePlan({
    deps,
    customerId: args.sessionId,
    courseId: args.courseId,
    geo: args.geo ?? null,
    startDate: args.startDate,
    preferredStartMinutes: args.preferredMinutes,
    totalLessons: args.totalLessons,
    holdTtlSeconds: Math.max(1, Math.round(args.holdMinutes * 60)),
  });
}

// ───────────────────────── changing one lesson of a held plan ─────────────────────────

export interface LearnerEditArgs {
  // deno-lint-ignore no-explicit-any
  client: any;
  engineInput: AvailabilityInput;
  sessionId: string;
  leadId: string;
  courseId: string;
  holdGroup: string;
  /** 1-based lesson of the held plan. */
  editLesson: number;
  /** With a pick the change is applied (a new hold replaces the old); without one the candidates are returned. */
  pick?: { date: string; start: string } | null;
  startDate: string;
  /** Tomorrow: nothing earlier is ever offered. */
  dateFrom: string;
  learner?: LearnerPrefs | null;
}

export type LearnerEditOutcome =
  | { ok: true; kind: "candidates"; instructorId: string; candidates: EditCandidate[] }
  | {
      ok: true;
      kind: "applied";
      instructorId: string;
      lessons: EditableLesson[];
      hold: { holdGroup: string; expiresAt: string; holdMinutes: number };
      windows: DayWindows | null;
      startDate: string;
    }
  | { ok: false; status: number; code: string; message: string };

const hhmmOf = (t: string): string => String(t).slice(0, 5);

/** Offer, or apply, a change of ONE lesson in the plan this session holds. See learnerPlanEdit.ts for the rules. */
export async function editLearnerPlan(args: LearnerEditArgs): Promise<LearnerEditOutcome> {
  const { client } = args;
  const rows = await fetchHoldRows(client, args.holdGroup, args.sessionId);
  const check = checkHoldForConversion(rows, { holdGroup: args.holdGroup, sessionId: args.sessionId, now: new Date() });
  if (!check.ok) return { ok: false, status: 409, code: check.code, message: check.message };
  const held = [...check.lessons].sort((a, b) => a.lesson - b.lesson);
  const instructorId = String(held[0].instructor_id);
  const lessons: EditableLesson[] = held.map((r) => ({
    lesson: r.lesson,
    date: String(r.date),
    start_time: hhmmOf(r.start_time),
    end_time: hhmmOf(r.end_time),
  }));

  const fromDate = args.startDate > args.dateFrom ? args.startDate : args.dateFrom;
  const toDate = lastAllowedDate(args.startDate, addMonthsIso);
  const eligible = areaEligibleInstructors(args.engineInput).filter((i) => String(i.id) === instructorId);
  if (eligible.length === 0 || fromDate > toDate) {
    return { ok: false, status: 409, code: "slot_conflict", message: "Your trainer has no other free times for this lesson right now." };
  }
  // This session's own hold is left out of the blocks (fetchLiveSoftHolds skips the caller's session), so the lesson being
  // changed, and the others, look free: the one-class-a-day rule inside learnerPlanEdit keeps the other lessons safe.
  const [scheduleRows, liveHolds] = await Promise.all([
    fetchAllScheduleWindow(client, fromDate, toDate, [instructorId]),
    fetchLiveSoftHolds(client, fromDate, toDate, args.sessionId),
  ]);
  const blocks: ScheduleBlock[] = [...(scheduleRows || []).map((r) => scheduleRowToBlock(r)), ...softHoldsToBlocks(liveHolds)];
  const grid = buildInstructorFreeGrid(
    { ...args.engineInput, gapMinutes: Math.max(args.engineInput.gapMinutes ?? 0, LEARNER_BUFFER_MINUTES), blocks, dates: datesBetween(fromDate, toDate) },
    eligible,
  ).get(instructorId) ?? new Map<string, number[]>();

  const windows = args.learner ? windowsByDay(args.learner) : null;
  const input = {
    lessons,
    editLesson: args.editLesson,
    free: grid,
    lessonMinutes: Math.floor(args.engineInput.slotConfig.slotDurationMinutes),
    fromDate,
    toDate,
    windows,
  };

  if (!args.pick) {
    const c = editCandidates(input);
    if (!c.ok) return { ok: false, status: 422, code: "validation_error", message: c.message };
    return { ok: true, kind: "candidates", instructorId, candidates: c.value };
  }
  const applied = applyEdit(input, args.pick);
  if (!applied.ok) {
    return { ok: false, status: applied.code === "unavailable" ? 409 : 422, code: applied.code === "unavailable" ? "slot_conflict" : "validation_error", message: applied.message };
  }
  const placed = await createSoftHold(client, {
    holdGroup: crypto.randomUUID(),
    sessionId: args.sessionId,
    leadId: args.leadId,
    courseId: args.courseId,
    instructorId,
    lessons: applied.value.map((l) => ({ lesson: l.lesson, date: l.date, start_time: l.start_time, end_time: l.end_time })),
  });
  if (!placed.ok) return { ok: false, status: 409, code: "slot_conflict", message: placed.message };
  return {
    ok: true,
    kind: "applied",
    instructorId,
    lessons: applied.value,
    hold: { holdGroup: placed.holdGroup, expiresAt: placed.expiresAt, holdMinutes: placed.holdMinutes },
    windows,
    startDate: args.startDate,
  };
}
