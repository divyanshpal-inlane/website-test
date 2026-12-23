// Changing ONE lesson of a held learner_v3 plan ("Change" on the schedule page).
//
// The customer keeps the instructor the scheduler chose and every other lesson; only this lesson moves. The rules are
// the scheduler's own, so a change can never break the plan:
//   * the same instructor (one instructor per course);
//   * ONE class a day and at most one empty calendar day between lessons;
//   * the 30-minute gap: the candidates come from the free grid built with that gap, and the held plan's own other
//     lessons are excluded by the one-a-day rule;
//   * not before the learner's start date, and not past two months after it (the scheduler's own limit);
//   * inside the learner's windows is PREFERRED, not required: a customer who presses Change is choosing on purpose, so
//     other free times are offered too, each marked with whether it is inside their windows.
// Everything is re-checked by the database when the new hold is placed (advisory-locked), so this is only the offer.
//
// Pure: no Deno or database imports.

import { dowOfOrd, insideWindows, type DayWindows } from "./learnerWindows.ts";
import { isoToOrd, ordToIso } from "./classScheduler.ts";
import { learnerLessonDaysFit } from "./learnerLessonSpacing.ts";

export interface EditableLesson {
  lesson: number;
  date: string; // yyyy-mm-dd
  start_time: string; // HH:MM
  end_time: string; // HH:MM
}

export interface EditCandidate {
  date: string;
  day: string; // monday ... sunday
  start: string; // HH:MM
  end: string; // HH:MM
  /** Inside the learner's own windows (they can still pick one that is not). */
  inPreference: boolean;
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const toMinutes = (t: string): number => {
  const m = /^(\d{2}):(\d{2})/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
export const minutesLabel = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export interface EditInput {
  /** The held plan, ordered by lesson. */
  lessons: readonly EditableLesson[];
  /** 1-based lesson to change. */
  editLesson: number;
  /** The instructor's free class starts per date (the gap-30 grid), with THIS session's own hold left out of the blocks. */
  free: ReadonlyMap<string, readonly number[]>;
  lessonMinutes: number;
  /** Inclusive range a lesson may be on. */
  fromDate: string;
  toDate: string;
  /** The learner's windows (null = no preference to mark against). */
  windows: DayWindows | null;
}

export type EditResult<T> = { ok: true; value: T } | { ok: false; code: "bad_lesson" | "unavailable"; message: string };

function validate(i: EditInput): { ok: true; current: EditableLesson; others: EditableLesson[] } | { ok: false; message: string } {
  const current = i.lessons.find((l) => l.lesson === i.editLesson);
  if (!current || !Number.isInteger(i.editLesson)) return { ok: false, message: "That lesson isn't part of your plan." };
  return { ok: true, current, others: i.lessons.filter((l) => l.lesson !== i.editLesson) };
}

/** Every free time this lesson could move to, in date order (nearest dates to the current one first when capped). */
export function editCandidates(i: EditInput, maxDates = 14): EditResult<EditCandidate[]> {
  const v = validate(i);
  if (!v.ok) return { ok: false, code: "bad_lesson", message: v.message };
  const taken = new Set(v.others.map((l) => l.date)); // one class a day
  const otherDays = v.others.map(l => isoToOrd(l.date));
  const currentOrd = isoToOrd(v.current.date);
  const out: EditCandidate[] = [];
  const dates = [...i.free.keys()]
    .filter((d) => d >= i.fromDate && d <= i.toDate && !taken.has(d) &&
      learnerLessonDaysFit([...otherDays, isoToOrd(d)]))
    .sort((a, b) => Math.abs(isoToOrd(a) - currentOrd) - Math.abs(isoToOrd(b) - currentOrd) || (a < b ? -1 : 1))
    .slice(0, maxDates)
    .sort();
  for (const date of dates) {
    const ord = isoToOrd(date);
    const ranges = i.windows?.get(dowOfOrd(ord));
    for (const start of [...(i.free.get(date) ?? [])].sort((a, b) => a - b)) {
      if (date === v.current.date && start === toMinutes(v.current.start_time)) continue; // where it already is
      out.push({
        date,
        day: DAYS[dowOfOrd(ord)],
        start: minutesLabel(start),
        end: minutesLabel(start + i.lessonMinutes),
        inPreference: i.windows ? insideWindows(ranges, start, start + i.lessonMinutes) : true,
      });
    }
  }
  return { ok: true, value: out };
}

/**
 * Move the lesson to (date, start). Returns the full plan: the picked time swapped in, lessons ordered by date and
 * renumbered (a lesson moved past a later one changes the order), or a clear reason it cannot be done.
 */
export function applyEdit(i: EditInput, pick: { date: string; start: string }): EditResult<EditableLesson[]> {
  const v = validate(i);
  if (!v.ok) return { ok: false, code: "bad_lesson", message: v.message };
  const offered = editCandidates(i, Number.MAX_SAFE_INTEGER);
  if (!offered.ok) return offered;
  const hit = offered.value.find((c) => c.date === pick.date && c.start === pick.start);
  if (!hit) {
    return { ok: false, code: "unavailable", message: "That time is unavailable or leaves more than one day between lessons. Please pick another." };
  }
  const moved: EditableLesson = { lesson: v.current.lesson, date: hit.date, start_time: hit.start, end_time: hit.end };
  const plan = [...v.others, moved].sort((a, b) => (a.date === b.date ? (a.start_time < b.start_time ? -1 : 1) : a.date < b.date ? -1 : 1));
  return { ok: true, value: plan.map((l, idx) => ({ ...l, lesson: idx + 1 })) };
}

/** The two-month limit of the scheduler: a lesson may be at most this late (start date + 2 months, minus a day). */
export function lastAllowedDate(startDate: string, addMonthsIso: (iso: string, n: number) => string): string {
  return ordToIso(isoToOrd(addMonthsIso(startDate, 2)) - 1);
}
