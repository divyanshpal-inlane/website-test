// The learner's scheduling preferences, exactly as the learner app's onboarding collects them.
//
// Source of truth (inlane-web-app):
//   * Learner.preferred_start_date                       "When do you want to start your lessons?"
//   * Learner.prefers_two_hour_classes + two_hour_days   "Can you take classes for more than 2 hours any day?" + which days
//   * schedule_preferences (day_of_week, time_slot)      the 7 days x 7 time-band grid ("when are you comfortable?"),
//                                                        "flexible" = every cell
//
// The time bands are the learner app's `TIME_SLOTS` (types/schedule.ts): 5-6, 6-9, 9-12, 12-15, 15-18, 18-21, 21-23.
// Days are Sunday = 0 (the learner app's convention).
//
// Pure: no Deno or database imports.

export const TIME_BANDS = ["5-6", "6-9", "9-12", "12-15", "15-18", "18-21", "21-23"] as const;
export type TimeBandKey = (typeof TIME_BANDS)[number];

/** The bands offered to customers. "5-6" (5 AM - 6 AM) is still understood in a request but is no longer offered, so "flexible" never includes it. */
export const OFFERED_BANDS = TIME_BANDS.filter((b) => b !== "5-6");

/** Minutes since midnight, [start, end). */
export const BAND_MINUTES: Record<TimeBandKey, [number, number]> = {
  "5-6": [300, 360],
  "6-9": [360, 540],
  "9-12": [540, 720],
  "12-15": [720, 900],
  "15-18": [900, 1080],
  "18-21": [1080, 1260],
  "21-23": [1260, 1380],
};

export interface LearnerPrefs {
  /** First day the learner can start (ISO). */
  startDate: string;
  /** "Any day, any time": every cell. */
  flexible: boolean;
  /** The selected grid cells (empty when flexible). */
  cells: Array<{ day: number; band: TimeBandKey }>;
  /** Days of week (Sunday = 0) on which the learner can take classes for more than 2 hours. */
  twoHourDays: number[];
}

export type Range = [number, number];
export type DayWindows = Map<number, Range[]>;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type Validation<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Validates the browser's preferences. Accepts the shape the funnel sends:
 *   { startDate, flexible, slots: [{ day, timeSlot }], twoHourDays: [1, 3] | ["Mon", "Wed"] }
 */
export function normalizeLearnerPrefs(raw: unknown, todayIso: string, maxStartDate?: string): Validation<LearnerPrefs> {
  const bad = (message: string): Validation<LearnerPrefs> => ({ ok: false, message });
  if (!raw || typeof raw !== "object") return bad("Tell us when you would like to start and when you are comfortable.");
  const p = raw as Record<string, unknown>;

  const startDate = typeof p.startDate === "string" ? p.startDate : "";
  if (!ISO.test(startDate) || Number.isNaN(Date.parse(`${startDate}T00:00:00Z`)) || new Date(`${startDate}T00:00:00Z`).toISOString().slice(0, 10) !== startDate) {
    return bad("Pick the date you would like to start.");
  }
  if (startDate < todayIso) return bad("The start date can't be in the past.");
  if (maxStartDate && startDate > maxStartDate) return bad("That start date is too far ahead to schedule right now. Pick an earlier date.");

  const flexible = p.flexible === true;
  const cells: LearnerPrefs["cells"] = [];
  if (!flexible) {
    const slots = Array.isArray(p.slots) ? p.slots : [];
    const seen = new Set<string>();
    for (const s of slots) {
      const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
      const day = Number(o.day);
      const band = String(o.timeSlot) as TimeBandKey;
      if (!Number.isInteger(day) || day < 0 || day > 6 || !TIME_BANDS.includes(band)) return bad("One of the times you picked is not valid.");
      const key = `${day}-${band}`;
      if (!seen.has(key)) {
        seen.add(key);
        cells.push({ day, band });
      }
    }
    if (cells.length === 0) return bad("Select at least one day and time that works for you.");
    const everyOffered = [0, 1, 2, 3, 4, 5, 6].every((d) => OFFERED_BANDS.every((b) => seen.has(`${d}-${b}`)));
    if (everyOffered) return { ok: true, value: { startDate, flexible: true, cells: [], twoHourDays: parseTwoHourDays(p.twoHourDays) } };
  }
  return { ok: true, value: { startDate, flexible, cells: cells.sort((a, b) => a.day - b.day || TIME_BANDS.indexOf(a.band) - TIME_BANDS.indexOf(b.band)), twoHourDays: parseTwoHourDays(p.twoHourDays) } };
}

function parseTwoHourDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<number>();
  for (const d of raw) {
    if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) out.add(d);
    else if (typeof d === "string") {
      const i = DAY_SHORT.findIndex((n) => n.toLowerCase() === d.trim().slice(0, 3).toLowerCase());
      if (i >= 0) out.add(i);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * The learner's comfortable windows per weekday, with touching bands merged ("6-9" + "9-12" = 6 AM to 12 PM), so a
 * lesson that straddles two bands the learner picked is still inside their comfortable time.
 */
export function windowsByDay(prefs: LearnerPrefs): DayWindows {
  const out: DayWindows = new Map();
  for (let day = 0; day < 7; day++) {
    const bands = prefs.flexible ? [...OFFERED_BANDS] : prefs.cells.filter((c) => c.day === day).map((c) => c.band);
    if (bands.length === 0) continue;
    const ranges = bands.map((b) => BAND_MINUTES[b]).sort((a, b) => a[0] - b[0]);
    const merged: Range[] = [];
    for (const [s, e] of ranges) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    out.set(day, merged);
  }
  return out;
}

/** Is [start, end) fully inside one of the ranges? */
export function insideWindows(ranges: Range[] | undefined, start: number, end: number): boolean {
  if (!ranges) return false;
  return ranges.some(([a, b]) => a <= start && end <= b);
}

/** Day of week (Sunday = 0) of a day ordinal (days since 1970-01-01, a Thursday). */
export const dowOfOrd = (ord: number): number => (((ord + 4) % 7) + 7) % 7;

/** A one-line readable summary for notes and the UI ("Mon, Wed 6 AM - 9 AM; Sat all day"). */
export function summariseLearnerPrefs(prefs: LearnerPrefs): string {
  if (prefs.flexible) return "Flexible - any day, any time";
  const byDay = new Map<number, TimeBandKey[]>();
  for (const c of prefs.cells) byDay.set(c.day, [...(byDay.get(c.day) ?? []), c.band]);
  const label = (b: TimeBandKey) => {
    const [s, e] = BAND_MINUTES[b];
    const h = (m: number) => `${((Math.floor(m / 60) + 11) % 12) + 1} ${m / 60 >= 12 && m / 60 < 24 ? "PM" : "AM"}`;
    return `${h(s)} - ${h(e)}`;
  };
  return [...byDay.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, bands]) => (bands.length === TIME_BANDS.length ? `${DAY_SHORT[d]} all day` : `${DAY_SHORT[d]} ${bands.map(label).join(", ")}`))
    .join("; ");
}
