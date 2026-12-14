// Customer scheduling preferences for the DP flow. The server re-validates everything (dpFlow.normalizeDpPreferences);
// this only gives the customer quick feedback and builds the payload.
//
// The form is the onboarding grid (7 days x time bands, Sunday = 0); it is converted to the time windows the server stores.

import { TIME_SLOTS, slotKey } from "./priorityHoldPreferences.js";

// Only a location-based offer can be renewed by checking the same pin. A
// scheduling shortfall needs a fresh schedule search. Never retry a payment.
export async function savePreferencesForOffer(offer, form, payload, { save, checkLocation }) {
  try {
    await save({ ...payload, shortageId: offer.shortageId });
    return offer;
  } catch (error) {
    if (error.status !== 404 || error.code !== "not_found" || offer.reason !== "NO_ACTIVE_INSTRUCTOR" ||
        !form.inActivationZone || form.serviceable || !Number.isFinite(form.latitude) || !Number.isFinite(form.longitude)) {
      throw error;
    }
  }

  const result = await checkLocation({
    latitude: form.latitude,
    longitude: form.longitude,
    location_label: form.locationName,
    input_source: "search",
  });
  const next = result.dp;
  if (result.serviceable !== false || !result.whiteZone || !next?.shortageId ||
      next.shortageId === offer.shortageId || next.reason !== offer.reason || next.amount !== offer.amount) {
    throw new Error("Availability or pricing has changed. Go back and select your pickup location again.");
  }
  await save({ ...payload, shortageId: next.shortageId });
  return next;
}

export const DP_DAYS = [
  { key: "mon", label: "Mon" },
  { key: "tue", label: "Tue" },
  { key: "wed", label: "Wed" },
  { key: "thu", label: "Thu" },
  { key: "fri", label: "Fri" },
  { key: "sat", label: "Sat" },
  { key: "sun", label: "Sun" },
];

/** The server accepts up to this many windows (a grid can produce several per day). */
export const MAX_WINDOWS = 30;

/** Half-hour options from 5:00 AM to 11:00 PM. */
export const DP_TIME_OPTIONS = (() => {
  const out = [];
  for (let m = 5 * 60; m <= 23 * 60; m += 30) {
    const hh = Math.floor(m / 60);
    const mm = m % 60;
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    out.push({ value: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`, label: `${h12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}` });
  }
  return out;
})();

const BAND_HOURS = { "5-6": [5, 6], "6-9": [6, 9], "9-12": [9, 12], "12-15": [12, 15], "15-18": [15, 18], "18-21": [18, 21], "21-23": [21, 23] };
const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const hhmm = (h) => `${String(h).padStart(2, "0")}:00`;

/**
 * The grid ("0-6-9" style keys, Sunday = 0) -> time windows. Adjacent bands on a day merge into one range, days with the
 * same ranges share a window, and all seven days means "any day" (an empty list).
 */
export function selectionToWindows(selection) {
  const chosen = new Set(selection || []);
  const groups = new Map();
  DAY_KEYS.forEach((_, d) => {
    const ranges = [];
    for (const band of TIME_SLOTS) {
      if (!chosen.has(slotKey(d, band))) continue;
      const [start, end] = BAND_HOURS[band];
      const last = ranges[ranges.length - 1];
      if (last && last[1] === start) last[1] = end;
      else ranges.push([start, end]);
    }
    if (!ranges.length) return;
    const key = JSON.stringify(ranges);
    if (!groups.has(key)) groups.set(key, { ranges, days: [] });
    groups.get(key).days.push(d);
  });
  const out = [];
  for (const g of groups.values()) {
    const days = g.days.length === 7 ? [] : [...g.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => DAY_KEYS[d]);
    for (const [start, end] of g.ranges) out.push({ days, start: hhmm(start), end: hhmm(end) });
  }
  return out;
}

export const emptyWindow = () => ({ days: [], start: "08:00", end: "09:00" });

export function emptyDpPreferences() {
  return { startDate: "", flexible: false, selection: [], transmission: "either", hasCar: null, notes: "" };
}

export function todayISO(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return ist.toISOString().slice(0, 10);
}

/** A customer-facing problem, or "" when the form is fine. */
export function validateDpPreferences(p, today = todayISO()) {
  if (!p.startDate) return "Please pick the date you'd like to start.";
  if (p.startDate < today) return "The start date can't be in the past.";
  if (p.flexible) return "";
  if (!(p.selection || []).length) return "Select at least one day and time that works for you, or choose \"I'm flexible\".";
  if (selectionToWindows(p.selection).length > MAX_WINDOWS) return "That's a lot of separate times. Select fewer, or choose \"I'm flexible\".";
  return "";
}

export function toDpPayload(p) {
  return {
    startDate: p.startDate,
    flexible: Boolean(p.flexible),
    windows: p.flexible ? [] : selectionToWindows(p.selection),
    transmission: p.transmission,
    hasCar: p.hasCar,
    notes: (p.notes || "").trim(),
  };
}
