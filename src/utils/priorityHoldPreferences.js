/**
 * The "no preferred slot" preference grid: the days and times of day that would work for the customer.
 *
 * It is the same grid the learner app shows during onboarding (7 days x 7 time bands, Sunday = 0, plus a
 * "flexible" option that selects everything), so what the customer tells us here reads exactly like the
 * preferences Ops already work with. Kept in sync with `supabase/functions/_shared/priorityHold.ts`
 * (a test compares the two).
 *
 * Pure: no React, no network.
 */

/** Time bands, as in the learner app's `TIME_SLOTS`. */
// The 5 AM - 6 AM band is no longer offered (owner, 2026-12-03).
export const TIME_SLOTS = ["6-9", "9-12", "12-15", "15-18", "18-21", "21-23"];

export const TIME_SLOT_LABELS = {
  "6-9": "6 AM - 9 AM",
  "9-12": "9 AM - 12 PM",
  "12-15": "12 PM - 3 PM",
  "15-18": "3 PM - 6 PM",
  "18-21": "6 PM - 9 PM",
  "21-23": "9 PM - 11 PM",
};

/** Compact labels for narrow screens (the full label is still used for accessibility and summaries). */
export const TIME_SLOT_SHORT_LABELS = {
  "6-9": "6-9 AM",
  "9-12": "9 AM-12",
  "12-15": "12-3 PM",
  "15-18": "3-6 PM",
  "18-21": "6-9 PM",
  "21-23": "9-11 PM",
};

/** Sunday = 0 (the learner app's convention). */
export const DAYS_OF_WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const slotKey = (day, timeSlot) => `${day}-${timeSlot}`;

/** Selection is a Set of "day-timeSlot" keys. Returns a NEW set. */
export function toggleSlot(selection, day, timeSlot) {
  const next = new Set(selection);
  const key = slotKey(day, timeSlot);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Select or clear a whole day (every band) or a whole band (every day). Returns a NEW set. */
export function toggleDay(selection, day) {
  const keys = TIME_SLOTS.map((t) => slotKey(day, t));
  const all = keys.every((k) => selection.has(k));
  const next = new Set(selection);
  keys.forEach((k) => (all ? next.delete(k) : next.add(k)));
  return next;
}

export function toggleBand(selection, timeSlot) {
  const keys = DAYS_OF_WEEK.map((_, d) => slotKey(d, timeSlot));
  const all = keys.every((k) => selection.has(k));
  const next = new Set(selection);
  keys.forEach((k) => (all ? next.delete(k) : next.add(k)));
  return next;
}

/** Everything selected = flexible. */
export function isEverythingSelected(selection) {
  return selection.size === DAYS_OF_WEEK.length * TIME_SLOTS.length;
}

/** The request body fragment the server expects. Flexible is sent as a flag, never as 49 cells. */
export function toPreferencesPayload(selection, flexible) {
  if (flexible || isEverythingSelected(selection)) return { flexible: true };
  const slots = [];
  for (const key of selection) {
    const [day, ...rest] = key.split("-");
    const timeSlot = rest.join("-");
    if (TIME_SLOTS.includes(timeSlot) && Number.isInteger(Number(day))) {
      slots.push({ day: Number(day), timeSlot });
    }
  }
  slots.sort((a, b) => a.day - b.day || TIME_SLOTS.indexOf(a.timeSlot) - TIME_SLOTS.indexOf(b.timeSlot));
  return { flexible: false, slots };
}

/** Why the form cannot be submitted yet, or null. */
export function validatePreferences(selection, flexible) {
  if (flexible || selection.size > 0) return null;
  return "Select at least one day and time that works for you.";
}

/** A short readable summary: "Thu 3 PM - 6 PM; Fri 3 PM - 6 PM, 6 PM - 9 PM". */
export function summarisePreferences(selection, flexible) {
  if (flexible || isEverythingSelected(selection)) return "Flexible - any day, any time";
  const byDay = new Map();
  for (const key of selection) {
    const [day, ...rest] = key.split("-");
    const label = TIME_SLOT_LABELS[rest.join("-")];
    if (!label) continue;
    const list = byDay.get(Number(day)) ?? [];
    list.push({ label, order: TIME_SLOTS.indexOf(rest.join("-")) });
    byDay.set(Number(day), list);
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([day, items]) =>
      items.length === TIME_SLOTS.length
        ? `${DAYS_SHORT[day]} all day`
        : `${DAYS_SHORT[day]} ${items.sort((a, b) => a.order - b.order).map((i) => i.label).join(", ")}`,
    )
    .join("; ");
}
