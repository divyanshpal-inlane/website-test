// The learner's scheduling preferences, copied from the learner app's onboarding form:
//   * a start date                                                (onboarding step 2: "When do you want to start your lessons?")
//   * "Can you take classes for more than 2 hours any day?" + the days      (step 2: prefers_two_hour_classes, two_hour_days)
//   * the days and 3-hour time bands you are comfortable in       (step 4: the 7 x 7 grid, or "flexible")
// The server (supabase/functions/_shared/learnerWindows.ts) validates the same shape and picks the instructor and every class.
//
// Pure: no React, no network. The grid cells reuse priorityHoldPreferences (same bands, Sunday = 0).

import { TIME_SLOTS, slotKey, toggleSlot, toPreferencesPayload } from "./priorityHoldPreferences.js";
import { OPERATIONAL_WINDOW_DAYS, earliestStartISO } from "../config/journey.js";

/** Two-hour days are shown Monday to Sunday, like the learner app; the value is the day of week, Sunday = 0. */
export const TWO_HOUR_DAY_CHOICES = [
  { label: "Mon", day: 1 },
  { label: "Tue", day: 2 },
  { label: "Wed", day: 3 },
  { label: "Thu", day: 4 },
  { label: "Fri", day: 5 },
  { label: "Sat", day: 6 },
  { label: "Sun", day: 0 },
];

export function emptyLearnerPrefs() {
  return { startDate: "", flexible: false, selection: [], twoHour: false, twoHourDays: [] };
}

export const selectionSet = (prefs) => new Set(prefs?.selection || []);

export function tomorrowISO(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60_000 + 86_400_000);
  return ist.toISOString().slice(0, 10);
}

/** The latest start date the server accepts: 90 days after tomorrow (classes then run up to two months from it). */
export const MAX_START_AHEAD_DAYS = 90;
export function maxStartISO(now = new Date()) {
  // never earlier than the first selectable date, whatever the window is set to
  const d = new Date(now.getTime() + 330 * 60_000 + (1 + MAX_START_AHEAD_DAYS) * 86_400_000 + OPERATIONAL_WINDOW_DAYS * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** Why the form cannot be submitted yet, or "". */
export function validateLearnerPrefs(p, earliest = earliestStartISO()) {
  if (!p || !p.startDate) return "Pick the date you'd like to start.";
  if (p.startDate < earliest) return "We schedule lessons from a little later. Pick a date from the calendar.";
  if (p.startDate > maxStartISO()) return "Pick a start date within the next three months.";
  if (!p.flexible && (p.selection || []).length === 0) return "Tick at least one time to continue";
  return "";
}

/** The request fragment the server expects. Flexible is a flag, never 49 cells. */
export function toLearnerPayload(p) {
  const grid = toPreferencesPayload(new Set(p.selection || []), Boolean(p.flexible));
  return {
    startDate: p.startDate,
    flexible: grid.flexible === true,
    slots: grid.flexible ? [] : grid.slots,
    twoHourDays: p.twoHour ? [...new Set(p.twoHourDays || [])].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b) : [],
  };
}

export { TIME_SLOTS };

/**
 * One tap on the grid. Tapping a time that is NOT selected picks that time on EVERY day (seven cells). Tapping a time that IS
 * selected takes off only that one cell, so a single day can be dropped without losing the rest of the row.
 */
export function changeSelection(selection, dayIndex, slot) {
  if (selection.has(slotKey(dayIndex, slot))) return toggleSlot(selection, dayIndex, slot);
  const next = new Set(selection);
  for (let day = 0; day < 7; day++) next.add(slotKey(day, slot));
  return next;
}

/** Tapping a time's name: pick it for every day, or, when it is already on every day, take it off every day. */
export function toggleTimeRow(selection, slot) {
  const keys = [0, 1, 2, 3, 4, 5, 6].map((day) => slotKey(day, slot));
  const next = new Set(selection);
  const allOn = keys.every((key) => next.has(key));
  for (const key of keys) {
    if (allOn) next.delete(key);
    else next.add(key);
  }
  return next;
}
