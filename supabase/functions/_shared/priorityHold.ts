// "No preferred slot" -> priority hold (PRD Phase 6).
//
// When the customer cannot find a slot they like, they tell us the days and times that WOULD work
// (same grid as the learner app's onboarding preferences), pay a refundable deposit, and the team
// books the class by phone. The deposit is refunded when no slot can be booked.
//
// Pure: no Deno or database imports. The edge function `priority-hold` does the I/O.

import { cratioCourseOption } from "./cratioCourseOption.ts";

// ───────────────────────── the preference grid (same as the learner app) ─────────────────────────

/** Same values as the learner app's `TIME_SLOTS` (`inlane-web-app/src/types/schedule.ts`). */
// The 5 AM - 6 AM band is no longer offered. An older browser may still send it: the cell is dropped, not rejected.
export const TIME_SLOTS = ["6-9", "9-12", "12-15", "15-18", "18-21", "21-23"] as const;
export type TimeSlotKey = (typeof TIME_SLOTS)[number];

export const TIME_SLOT_LABELS: Record<TimeSlotKey, string> = {
  "6-9": "6–9 AM",
  "9-12": "9 AM–12 PM",
  "12-15": "12–3 PM",
  "15-18": "3–6 PM",
  "18-21": "6–9 PM",
  "21-23": "9–11 PM",
};

/** Sunday = 0, as in the learner app. */
export const DAYS_OF_WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface PreferenceSlot {
  day: number;
  timeSlot: TimeSlotKey;
}

export interface NormalizedPreferences {
  flexible: boolean;
  slots: PreferenceSlot[];
}

export type PreferenceResult =
  | { ok: true; value: NormalizedPreferences }
  | { ok: false; message: string };

/**
 * Validates the customer's preferences. Flexible = every day and every time (stored as all 49 slots,
 * exactly like the learner app: "flexible" is never an empty list). Otherwise at least one valid,
 * distinct (day, time) pair is required.
 */
export function normalizePreferences(input: unknown): PreferenceResult {
  if (!input || typeof input !== "object") {
    return { ok: false, message: "Tell us which days and times work for you." };
  }
  const raw = input as { flexible?: unknown; slots?: unknown };
  if (raw.flexible === true) {
    const all: PreferenceSlot[] = [];
    for (let day = 0; day < 7; day++) for (const timeSlot of TIME_SLOTS) all.push({ day, timeSlot });
    return { ok: true, value: { flexible: true, slots: all } };
  }
  if (!Array.isArray(raw.slots) || raw.slots.length === 0) {
    return { ok: false, message: "Select at least one day and time that works for you." };
  }
  if (raw.slots.length > 7 * TIME_SLOTS.length) {
    return { ok: false, message: "Too many time slots were selected." };
  }
  const seen = new Set<string>();
  const slots: PreferenceSlot[] = [];
  for (const s of raw.slots) {
    const day = (s as { day?: unknown })?.day;
    const timeSlot = (s as { timeSlot?: unknown })?.timeSlot;
    if (!Number.isInteger(day) || (day as number) < 0 || (day as number) > 6) {
      return { ok: false, message: "One of the selected days is not valid." };
    }
    if (timeSlot === "5-6") continue; // no longer offered
    if (typeof timeSlot !== "string" || !(TIME_SLOTS as readonly string[]).includes(timeSlot)) {
      return { ok: false, message: "One of the selected times is not valid." };
    }
    const key = `${day}-${timeSlot}`;
    if (seen.has(key)) continue; // a repeated tap is harmless
    seen.add(key);
    slots.push({ day: day as number, timeSlot: timeSlot as TimeSlotKey });
  }
  if (slots.length === 0) return { ok: false, message: "Select at least one day and time that works for you." };
  slots.sort((a, b) => a.day - b.day || TIME_SLOTS.indexOf(a.timeSlot) - TIME_SLOTS.indexOf(b.timeSlot));
  return { ok: true, value: { flexible: false, slots } };
}

/**
 * A short readable summary, grouped by day: "Thu 3 PM - 6 PM; Fri 3 PM - 6 PM, 6 PM - 9 PM".
 * Flexible is reported as such. Used in the CRM note and in the funnel event.
 */
export function summarisePreferences(p: NormalizedPreferences): string {
  if (p.flexible) return "Flexible - any day, any time";
  const byDay = new Map<number, string[]>();
  for (const s of p.slots) {
    const list = byDay.get(s.day) ?? [];
    list.push(TIME_SLOT_LABELS[s.timeSlot]);
    byDay.set(s.day, list);
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([day, labels]) =>
      labels.length === TIME_SLOTS.length ? `${DAY_SHORT[day]} all day` : `${DAY_SHORT[day]} ${labels.join(", ")}`,
    )
    .join("; ");
}

// ───────────────────────── settings ─────────────────────────

export interface PriorityHoldSettings {
  /** The whole feature. Absent row = OFF. */
  enabled: boolean;
  /** Deposit in rupees. */
  amount: number;
  /** Create the CRM lead after payment. Absent = OFF (no real CRM lead is ever created by default). */
  cratioEnabled: boolean;
}

export function readPriorityHoldSettings(value: unknown): PriorityHoldSettings {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const amount = Number(v.amount);
  return {
    enabled: v.enabled === true,
    amount: Number.isInteger(amount) && amount >= 1 && amount <= 100_000 ? amount : 1000,
    cratioEnabled: v.cratio_enabled === true,
  };
}

// ───────────────────────── CRM lead ─────────────────────────

/** The stage the CRM expects. Spelled exactly as in the CRM ("DP Paid - Classes"). */
export const CRATIO_LEAD_STAGE = "DP Paid - Classes";

/** Strips control characters and trims, for free text that goes into the CRM. */
export function cleanText(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  // deno-lint-ignore no-control-regex
  return input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function formatRupees(amount: number): string {
  return `Rs ${amount.toLocaleString("en-IN")}`;
}

export interface NoteInput {
  amount: number;
  preferences: NormalizedPreferences;
  /** The times the customer tried on the schedule page, e.g. ["10:00", "11:00"]. */
  attemptedTimes?: string[];
  attemptedStartDate?: string | null;
  courseName?: string | null;
}

/**
 * The text for the CRM's "Additional Notes" field. Example:
 *   Paid Rs 1,000 (refundable if no slot can be booked). Want classes at: Thu 3 PM - 6 PM; Fri 3 PM - 6 PM.
 *   Tried on website: start 2026-12-05, 10:00, 11:00. Course: Beginner course.
 */
export function buildAdditionalNote(n: NoteInput): string {
  const parts = [
    `Paid ${formatRupees(n.amount)} (refundable if no slot can be booked).`,
    `Want classes at: ${summarisePreferences(n.preferences)}.`,
  ];
  const times = (n.attemptedTimes ?? []).map((t) => cleanText(t, 5)).filter(Boolean);
  if (n.attemptedStartDate || times.length > 0) {
    const bits = [n.attemptedStartDate ? `start ${cleanText(n.attemptedStartDate, 10)}` : "", ...times].filter(Boolean);
    parts.push(`Tried on website: ${bits.join(", ")}.`);
  }
  if (n.courseName) parts.push(`Course: ${cleanText(n.courseName, 60)}.`);
  return parts.join(" ").slice(0, 480);
}

export interface CratioLeadInput {
  name: string;
  email: string;
  /** Last 10 digits. */
  phone10: string;
  locality: string;
  amountPaid: number;
  note: string;
  course: { name: string; price: number | null; totalLessons: number | null };
  hasFourWheelerDl: boolean | null;
}

/**
 * The flat payload posted to the CRM webhook (same style as the other website leads: string values).
 * Keys beyond the ones the website already sends (`email, name, phone, locality, adName, leadSource,
 * serviceInterest`) are named after the CRM's own field labels. The CRM-side mapping of
 * `leadStage` and `additionalNotes` must exist before this is switched on.
 */
export function buildPriorityHoldCratioBase(i: CratioLeadInput): Record<string, string> {
  const price = i.course.price != null && Number.isFinite(i.course.price) ? String(Math.round(i.course.price)) : "";
  return {
    email: i.email,
    name: i.name,
    phone: `91${i.phone10}`,
    locality: i.locality,
    adName: "Website Priority Hold",
    leadSource: "Website",
    serviceInterest: "4W learning",
    leadStage: CRATIO_LEAD_STAGE,
    additionalNotes: i.note,
    customerLocation: i.locality,
    serviceType: "4W learning",
    fourWheelerDl: i.hasFourWheelerDl === null ? "" : i.hasFourWheelerDl ? "yes" : "no",
    courseApplicable: cratioCourseOption(i.course.name, i.hasFourWheelerDl == null ? null : i.hasFourWheelerDl ? "dl" : "none"),
    courseTenure: i.course.totalLessons != null ? `${i.course.totalLessons} Hours` : "",
    courseFee: price,
    priceOffered: price,
    amountPaid: String(i.amountPaid),
    refundAmount: "",
  };
}
