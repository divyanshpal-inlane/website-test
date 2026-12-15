// Phase 4 — Down Payment (DP) flow: pure rules. No Deno or database imports, so the Node test harness runs it.
//
// The DP flow is for customers we cannot assign an instructor for their COMPLETE course. There are exactly two
// genuine triggers, both taken from signals the system already produces (nothing new decides availability):
//
//   Case A  NO_ACTIVE_INSTRUCTOR      the point is inside the white (serviceable) zone, but no active instructor's
//                                     driving-zone polygon covers it (`resolveServiceability().serviceable === false`)
//   Case B  COURSE_ASSIGNMENT_FAILED  instructors serve the point, but the class scheduler returned `ok: false`
//                                     with reason INSUFFICIENT_SLOTS or NO_AVAILABILITY (the full course cannot be
//                                     assigned)
//
// Everything else is NOT a trigger: a point outside the white zone, a zone lookup that failed, a transient hold
// conflict (CONTENTION), invalid input, an already assigned learner, timeouts and 5xx errors.

// ───────────────────────── triggers ─────────────────────────

export const SHORTAGE_REASONS = ["NO_ACTIVE_INSTRUCTOR", "COURSE_ASSIGNMENT_FAILED"] as const;
export type ShortageReason = (typeof SHORTAGE_REASONS)[number];

/** Scheduler failure reasons that mean "the complete course cannot be assigned". */
export const ASSIGNMENT_FAILURE_REASONS = ["INSUFFICIENT_SLOTS", "NO_AVAILABILITY"] as const;

/** Case B: maps the scheduler's failure reason to a shortage reason, or null when it is not a genuine shortage. */
export function classifyAssignmentFailure(failureReason: unknown): ShortageReason | null {
  return typeof failureReason === "string" && (ASSIGNMENT_FAILURE_REASONS as readonly string[]).includes(failureReason)
    ? "COURSE_ASSIGNMENT_FAILED"
    : null;
}

export interface LocationVerdict {
  /** Inside the white zone? `null` = could not be determined (never a trigger). */
  inWhiteZone: boolean | null;
  /** `resolveServiceability().serviceable`. */
  serviceable: boolean;
}

/** Case A: inside the white zone, yet nobody serves the point. Undetermined zone = no trigger. */
export function classifyLocation(v: LocationVerdict): ShortageReason | null {
  return v.inWhiteZone === true && v.serviceable === false ? "NO_ACTIVE_INSTRUCTOR" : null;
}

/** Customer-facing popup text, reason specific (wording fixed by the product spec). */
export function dpPopupMessage(reason: ShortageReason, amountRupees: number): string {
  const amount = `₹${amountRupees.toLocaleString("en-IN")}`;
  return reason === "NO_ACTIVE_INSTRUCTOR"
    ? `We currently don't have an active instructor available in your area. You can proceed by paying a ${amount} down payment.`
    : `We currently cannot assign an instructor for your complete course schedule. You can proceed by paying a ${amount} down payment.`;
}

/**
 * What the customer pays and how the down payment is treated, for the payment page. The down payment is taken now; it is
 * refunded if no instructor can be assigned, and otherwise adjusted against the course fee, so the balance is the course
 * fee minus the down payment. `courseFee` is null when the course is not known yet (then no balance is shown).
 */
export interface DpBreakdown {
  downPayment: number;
  courseFee: number | null;
  /** What is still to pay once an instructor is assigned (never below zero). */
  balance: number | null;
}

export function dpBreakdown(downPaymentRupees: number, courseFeeRupees: number | null | undefined): DpBreakdown {
  const down = Math.round(Number(downPaymentRupees) || 0);
  const fee = courseFeeRupees == null || !Number.isFinite(Number(courseFeeRupees)) || Number(courseFeeRupees) <= 0 ? null : Math.round(Number(courseFeeRupees));
  return { downPayment: down, courseFee: fee, balance: fee == null ? null : Math.max(0, fee - down) };
}

/**
 * One record per genuine shortage instance. The fingerprint makes retries of the SAME request collapse into the
 * same open record:
 *   Case A  the place (coordinates rounded to ~100 m)
 *   Case B  the course
 * A genuinely separate request (another place, another course, or after the earlier record was paid / declined)
 * gets its own record.
 */
export function shortageFingerprint(
  reason: ShortageReason,
  input: { latitude?: number | null; longitude?: number | null; courseId?: string | null },
): string {
  if (reason === "NO_ACTIVE_INSTRUCTOR") {
    const lat = Number.isFinite(input.latitude as number) ? (input.latitude as number).toFixed(3) : "na";
    const lng = Number.isFinite(input.longitude as number) ? (input.longitude as number).toFixed(3) : "na";
    return `A|${lat}|${lng}`;
  }
  return `B|${input.courseId ?? "na"}`;
}

/** Two points this close (metres) in one session are the same place. */
export const SAME_PLACE_METRES = 150;

/** Great-circle distance in metres (haversine). */
export function distanceMetres(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ───────────────────────── settings ─────────────────────────

export interface DpSettings {
  /** The popup, the preference page and payment. Absent row = OFF. */
  enabled: boolean;
  /** Down payment in rupees (never hard-coded in the browser). */
  amount: number;
  /** Deposit for licence-first classes; null until explicitly configured. */
  noLicenceAmount: number | null;
  /** Create the CRM lead after a verified payment. Absent = OFF. */
  cratioEnabled: boolean;
  /** Per-field overrides for the CRM webhook keys: `{ internalName: "theirKey" | null }` (null = do not send). */
  cratioKeys: Record<string, string | null>;
}

export function readDpSettings(value: unknown): DpSettings {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const amount = Number(v.amount);
  const noLicenceAmount = Number(v.no_licence_amount);
  const keys: Record<string, string | null> = {};
  if (v.cratio_keys && typeof v.cratio_keys === "object") {
    for (const [k, val] of Object.entries(v.cratio_keys as Record<string, unknown>)) {
      if (val === null) keys[k] = null;
      else if (typeof val === "string" && /^[A-Za-z][A-Za-z0-9_ -]{0,60}$/.test(val)) keys[k] = val;
    }
  }
  return {
    enabled: v.enabled === true,
    amount: Number.isInteger(amount) && amount >= 1 && amount <= 100_000 ? amount : 1000,
    noLicenceAmount: Number.isInteger(noLicenceAmount) && noLicenceAmount >= 1 && noLicenceAmount <= 100_000 ? noLicenceAmount : null,
    cratioEnabled: v.cratio_enabled === true,
    cratioKeys: keys,
  };
}

// ───────────────────────── customer preferences ─────────────────────────

/** Monday-first, like the instructor onboarding screen. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const WEEKDAY_LABEL: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

export const TRANSMISSIONS = ["manual", "automatic", "either"] as const;
export type Transmission = (typeof TRANSMISSIONS)[number];

export interface TimeWindow {
  /** Empty = any day. */
  days: Weekday[];
  /** "HH:MM", multiples of 30 minutes. */
  start: string;
  end: string;
}

export interface DpPreferences {
  /** Earliest date the customer wants classes to begin (ISO). */
  startDate: string;
  /** Any day, any time works. */
  flexible: boolean;
  windows: TimeWindow[];
  transmission: Transmission;
  /** Does the customer have a car to practise in? `null` = not answered. */
  hasCar: boolean | null;
  notes: string;
}

export type PreferenceResult = { ok: true; value: DpPreferences } | { ok: false; message: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):(00|30)$/;
const MAX_WINDOWS = 30;
const EARLIEST = "05:00";
const LATEST = "23:00";

export function cleanText(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  // deno-lint-ignore no-control-regex
  return input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function isRealDate(iso: string): boolean {
  if (!ISO_DATE.test(iso)) return false;
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
}

/**
 * Validates the preference form. `todayIso` is the customer's calendar today (IST); the start date must be today or
 * later and within 180 days. A start date is always required; so is either "flexible" or at least one valid window.
 */
export function normalizeDpPreferences(input: unknown, todayIso: string): PreferenceResult {
  if (!input || typeof input !== "object") return { ok: false, message: "Tell us when you'd like to learn." };
  const raw = input as Record<string, unknown>;

  const startDate = typeof raw.startDate === "string" ? raw.startDate : "";
  if (!isRealDate(startDate)) return { ok: false, message: "Pick the date you'd like your classes to start from." };
  if (startDate < todayIso) return { ok: false, message: "The start date can't be in the past." };
  const limit = new Date(Date.parse(`${todayIso}T00:00:00Z`) + 180 * 86_400_000).toISOString().slice(0, 10);
  if (startDate > limit) return { ok: false, message: "Please pick a start date within the next six months." };

  const transmission = (TRANSMISSIONS as readonly string[]).includes(String(raw.transmission))
    ? (raw.transmission as Transmission)
    : "either";
  const hasCar = typeof raw.hasCar === "boolean" ? raw.hasCar : null;
  const notes = cleanText(raw.notes, 300);
  const flexible = raw.flexible === true;

  const windows: TimeWindow[] = [];
  if (!flexible) {
    if (!Array.isArray(raw.windows) || raw.windows.length === 0) {
      return { ok: false, message: "Add at least one time that works for you, or choose \"I'm flexible\"." };
    }
    if (raw.windows.length > MAX_WINDOWS) return { ok: false, message: "Please keep it to thirty time windows or fewer." };
    for (const w of raw.windows) {
      const o = (w && typeof w === "object" ? w : {}) as Record<string, unknown>;
      const start = String(o.start ?? "");
      const end = String(o.end ?? "");
      if (!HHMM.test(start) || !HHMM.test(end)) return { ok: false, message: "Times must be on the hour or half hour." };
      if (start < EARLIEST || end > LATEST) return { ok: false, message: "Please choose times between 5 AM and 11 PM." };
      if (start >= end) return { ok: false, message: "A time window must end after it starts." };
      const daysRaw = Array.isArray(o.days) ? o.days : [];
      const days: Weekday[] = [];
      for (const d of daysRaw) {
        if (!(WEEKDAYS as readonly string[]).includes(String(d))) return { ok: false, message: "One of the selected days is not valid." };
        if (!days.includes(d as Weekday)) days.push(d as Weekday);
      }
      days.sort((a, b) => WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(b));
      const dup = windows.some((x) => x.start === start && x.end === end && x.days.join() === days.join());
      if (!dup) windows.push({ days, start, end });
    }
  }
  return { ok: true, value: { startDate, flexible, windows, transmission, hasCar, notes } };
}

/** "08:00" -> "8", "16:30" -> "4:30" (12-hour clock, no leading zero). */
function clock12(hhmm: string): { text: string; pm: boolean } {
  const [h, m] = hhmm.split(":").map(Number);
  const pm = h >= 12;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return { text: m === 0 ? `${h12}` : `${h12}:${String(m).padStart(2, "0")}`, pm };
}

/** "8-9 AM", "4:30-5:30 PM", "11 AM-1 PM". */
export function formatWindowTime(start: string, end: string): string {
  const a = clock12(start);
  const b = clock12(end);
  return a.pm === b.pm ? `${a.text}-${b.text} ${b.pm ? "PM" : "AM"}` : `${a.text} ${a.pm ? "PM" : "AM"}-${b.text} ${b.pm ? "PM" : "AM"}`;
}

export function formatDays(days: readonly Weekday[]): string {
  if (days.length === 0 || days.length === 7) return "Any day";
  return days.map((d) => WEEKDAY_LABEL[d]).join(", ");
}

export function formatStartDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1];
  return `${d} ${mon} ${y}`;
}

/** "Mon, Wed 8-9 AM or 9-10 AM; Any day 4:30-5:30 PM" — windows with the same days are joined with "or". */
export function summariseWindows(p: DpPreferences): string {
  if (p.flexible) return "Flexible - any day, any time";
  const groups = new Map<string, string[]>();
  for (const w of p.windows) {
    const key = formatDays(w.days);
    const list = groups.get(key) ?? [];
    list.push(formatWindowTime(w.start, w.end));
    groups.set(key, list);
  }
  return [...groups.entries()].map(([days, times]) => `${days} ${times.join(" or ")}`).join("; ");
}

const TRANSMISSION_LABEL: Record<Transmission, string> = {
  manual: "Manual",
  automatic: "Automatic",
  either: "Manual or automatic",
};

// ───────────────────────── notes for the CRM ─────────────────────────

export const REASON_SHORT: Record<ShortageReason, string> = {
  NO_ACTIVE_INSTRUCTOR: "NO ACTIVE INSTRUCTOR IN AREA",
  COURSE_ASSIGNMENT_FAILED: "COMPLETE COURSE COULD NOT BE ASSIGNED",
};

export interface NoteContext {
  amountRupees: number;
  reason: ShortageReason;
  preferences: DpPreferences;
  paymentId?: string | null;
  paidAtIst?: string | null;
  course?: { name: string; price: number | null; totalLessons: number | null } | null;
  location?: { label: string | null; latitude: number | null; longitude: number | null } | null;
  /** What the customer originally asked for on the slot picker (Case B). */
  originalRequest?: { startDate?: string | null; preferredTimes?: string[] } | null;
  algorithmFlag?: string | null;
}

/**
 * The one-line follow-up note the sales team reads first, in the style they already write:
 *   "DP PAID 1000 | WANTS CLASSES FROM 24 DEC 2026 | PREFERS: Mon 4-5 PM or 4:30-5:30 PM; Any day 8-9 AM | MANUAL CAR | NO ACTIVE INSTRUCTOR IN AREA"
 */
export function buildFollowUpNote(n: NoteContext): string {
  const parts = [`DP PAID ${n.amountRupees}`, `WANTS CLASSES FROM ${formatStartDate(n.preferences.startDate).toUpperCase()}`, `PREFERS: ${summariseWindows(n.preferences)}`];
  if (n.preferences.transmission !== "either") parts.push(`${n.preferences.transmission.toUpperCase()} CAR`);
  if (n.preferences.hasCar !== null) parts.push(n.preferences.hasCar ? "HAS A CAR" : "NO CAR");
  parts.push(REASON_SHORT[n.reason]);
  return parts.join(" | ").slice(0, 480);
}

/** The structured, readable note for "Additional Notes". */
export function buildAdditionalNote(n: NoteContext): string {
  const money = `Rs ${n.amountRupees.toLocaleString("en-IN")}`;
  const lines: string[] = [
    `DP PAID: ${money} (refundable if no instructor can be assigned)${n.paymentId ? ` | Payment ID: ${n.paymentId}` : ""}${n.paidAtIst ? ` | ${n.paidAtIst}` : ""}`,
    n.reason === "NO_ACTIVE_INSTRUCTOR"
      ? "WHY: no active instructor in the customer's area (location is inside our service zone)."
      : `WHY: instructors serve the area but the complete course could not be assigned${n.algorithmFlag ? ` (${n.algorithmFlag})` : ""}.`,
  ];
  if (n.course) {
    const bits = [n.course.name];
    if (n.course.totalLessons) bits.push(`${n.course.totalLessons} lessons`);
    if (n.course.price != null) bits.push(`Rs ${Math.round(n.course.price).toLocaleString("en-IN")}`);
    lines.push(`COURSE: ${bits.join(" | ")}`);
  }
  if (n.location?.label) {
    const coords = n.location.latitude != null && n.location.longitude != null ? ` (${n.location.latitude.toFixed(4)}, ${n.location.longitude.toFixed(4)})` : "";
    lines.push(`LOCATION: ${n.location.label}${coords}`);
  }
  const o = n.originalRequest;
  if (o && (o.startDate || (o.preferredTimes && o.preferredTimes.length > 0))) {
    const t = (o.preferredTimes ?? []).join(", ");
    lines.push(`ORIGINAL REQUEST: ${o.startDate ? `start ${o.startDate}` : ""}${o.startDate && t ? ", " : ""}${t ? `preferred times ${t}` : ""}`);
  }
  lines.push(`CLASSES FROM: ${formatStartDate(n.preferences.startDate)}`);
  lines.push(`PREFERRED DAYS / TIMES: ${summariseWindows(n.preferences)}`);
  const veh = [`Transmission: ${TRANSMISSION_LABEL[n.preferences.transmission]}`];
  if (n.preferences.hasCar !== null) veh.push(`Has a car: ${n.preferences.hasCar ? "Yes" : "No"}`);
  lines.push(veh.join(" | "));
  if (n.preferences.notes) lines.push(`CUSTOMER NOTE: ${n.preferences.notes}`);
  return lines.join("\n").slice(0, 1500);
}

// ───────────────────────── Cratio payload ─────────────────────────

/** The stage the CRM expects, spelled exactly as in the CRM. */
export const CRATIO_LEAD_STAGE = "DP Paid - Classes";

/**
 * Default webhook key for every field we may send. The CRM maps these keys to its own fields, and that mapping is
 * configured on the CRM side. `leadStage`, `leadSource`, `leadDate`, `amount`, `name`, `email`, `phone` and the utm_*
 * keys are the ones the rest of the system already sends; the others are named after the CRM's field labels and are
 * overridable (or removable) per field with `app_settings.priority_hold.cratio_keys` without a deploy.
 */
export const DEFAULT_CRATIO_KEYS = {
  name: "name",
  email: "email",
  phone: "phone",
  leadStage: "leadStage",
  leadSource: "leadSource",
  leadDate: "leadDate",
  amount: "amount",
  additionalNotes: "additionalNotes",
  nextFollowUpNotes: "nextFollowUpNotes",
  customerLocation: "customerLocation",
  locality: "locality",
  adName: "adName",
  serviceInterest: "serviceInterest",
  serviceType: "serviceType",
  fourWheelerDl: "fourWheelerDl",
  twoWheelerDl: "twoWheelerDl",
  courseApplicable: "courseApplicable",
  courseTenure: "courseTenure",
  courseFee: "courseFee",
  priceOffered: "priceOffered",
  expectedRevenue: "expectedRevenue",
  vehicleType: "vehicleType",
  hasCar: "hasCar",
  source: "source",
  campaignName: "campaignName",
  campaignContent: "campaignContent",
  medium: "medium",
  clickId: "gclid",
  paymentId: "paymentId",
  paymentAmount: "amountPaid",
  paymentStatus: "paymentStatus",
  paymentGateway: "paymentGateway",
  paymentOrderId: "paymentOrderId",
  paidAt: "paidAt",
  shortageReason: "shortageReason",
} as const;
export type CratioField = keyof typeof DEFAULT_CRATIO_KEYS;

export interface CratioLeadInput {
  name: string;
  email: string;
  phone10: string;
  amountRupees: number;
  reason: ShortageReason;
  preferences: DpPreferences;
  followUpNote: string;
  additionalNote: string;
  locationLabel: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  course: { name: string; price: number | null; totalLessons: number | null } | null;
  quotedTotal?: number | null;
  licenceFirst?: boolean;
  licenceServiceCode?: string | null;
  fourWheelerDl: boolean | null;
  twoWheelerDl: boolean | null;
  payment: { paymentId: string; orderId: string; status: string; gateway: string; paidAtIso: string | null };
  attribution: { utmSource?: string | null; utmMedium?: string | null; utmCampaign?: string | null; utmContent?: string | null; gclid?: string | null };
  leadDateIso: string;
}

import { pinFields } from "./cratioPickup.ts";
import { cratioCourseOption } from "./cratioCourseOption.ts";
import { cratioServiceType, licenceServiceForCodes } from "./cratioServiceType.ts";
import { CUSTOMER_FUNNEL_SOURCE, dpCratioAttribution, STAGE } from "./cratioFunnelRest.ts";

const yesNo = (v: boolean | null): string => (v === null ? "" : v ? "Yes" : "No");

/**
 * The flat payload posted to the CRM webhook. Only fields we actually have are sent (an empty value is omitted);
 * fields the customer cannot know (lead owner, intent, segmentation, call date, discount, refund amount, state of DL,
 * car buying and selling) are deliberately NOT sent: the team sets them. A deposit customer has no instructor at
 * payment time, so no instructor name is sent here; the assignment is read from the enrollment when it exists.
 * The selected pick-up is sent as `customerLocation`, and its `latitude` / `longitude` when both are known.
 * Prices come from the courses table, never from a constant.
 */
export function buildCratioLead(i: CratioLeadInput, overrides: Record<string, string | null> = {}): Record<string, string> {
  const { source, campaign } = dpCratioAttribution(i.attribution.utmSource, i.attribution.utmCampaign);
  const price = i.course?.price != null && Number.isFinite(i.course.price) ? String(Math.round(i.course.price)) : "";
  const quote = i.quotedTotal != null && Number.isFinite(i.quotedTotal) ? String(Math.round(i.quotedTotal)) : price;
  const vehicle = i.preferences.transmission === "manual" ? "Manual Vehicle" : i.preferences.transmission === "automatic" ? "Automatic Vehicle" : "";
  const selection = i.licenceFirst ? licenceServiceForCodes([i.licenceServiceCode]) : null;
  const selectedNote = selection === "LL_DL" ? "Licence selection: learner's + driving licence." :
    selection === "LL" ? "Licence selection: learner's licence only." : "";
  const values: Record<CratioField, string> = {
    name: i.name,
    email: i.email,
    phone: `91${i.phone10}`,
    leadStage: i.licenceFirst ? STAGE.DP_LL_DL : CRATIO_LEAD_STAGE,
    leadSource: CUSTOMER_FUNNEL_SOURCE,
    leadDate: i.leadDateIso,
    amount: String(i.amountRupees),
    additionalNotes: [i.additionalNote, selectedNote].filter(Boolean).join("\n"),
    nextFollowUpNotes: i.followUpNote,
    customerLocation: i.locationLabel,
    locality: i.locationLabel,
    // adName / serviceInterest: the Cratio webhook only creates a lead when they are present (it ignores a payload
    // without them), the same shape as the existing price-unlock and popup leads.
    adName: "Website Funnel - DP Paid",
    serviceInterest: i.course?.name ?? "Driving course",
    serviceType: cratioServiceType(selection, Boolean(i.course) || !i.licenceFirst, i.licenceFirst),
    fourWheelerDl: yesNo(i.fourWheelerDl).toLowerCase(),
    twoWheelerDl: yesNo(i.twoWheelerDl).toLowerCase(),
    courseApplicable: cratioCourseOption(i.course?.name, i.fourWheelerDl == null ? null : i.fourWheelerDl ? "dl" : "none"),
    courseTenure: i.course?.totalLessons != null ? `${i.course.totalLessons} Hours` : "",
    courseFee: price,
    priceOffered: quote,
    expectedRevenue: quote,
    vehicleType: vehicle,
    hasCar: yesNo(i.preferences.hasCar),
    source: CUSTOMER_FUNNEL_SOURCE,
    campaignName: campaign,
    campaignContent: i.attribution.utmContent ?? "",
    medium: i.attribution.utmMedium ?? "",
    clickId: i.attribution.gclid ?? "",
    paymentId: i.payment.paymentId,
    paymentAmount: String(i.amountRupees),
    paymentStatus: i.payment.status,
    paymentGateway: i.payment.gateway,
    paymentOrderId: i.payment.orderId,
    paidAt: i.payment.paidAtIso ?? "",
    shortageReason: i.reason,
  };
  const out: Record<string, string> = {};
  for (const field of Object.keys(values) as CratioField[]) {
    const key = field in overrides ? overrides[field] : DEFAULT_CRATIO_KEYS[field];
    if (key === null || key === undefined) continue; // removed by the override
    const value = values[field];
    if (value === "" || value == null) continue;
    out[key] = value;
  }
  Object.assign(out, pinFields(i));
  out["utm_source"] = source;
  if (i.attribution.utmMedium) out["utm_medium"] = i.attribution.utmMedium;
  out["utm_campaign"] = campaign;
  return out;
}

/** Best-effort: the lead id the CRM returned, if its reply carries one. */
export function extractCratioLeadId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  for (const key of ["lead_id", "leadId", "LeadID", "id", "ID", "lead_no", "leadNo"]) {
    const v = o[key];
    if ((typeof v === "string" && v.trim()) || (typeof v === "number" && Number.isFinite(v))) return String(v).trim().slice(0, 64);
  }
  for (const nested of ["data", "result", "lead"]) {
    const inner = extractCratioLeadId(o[nested]);
    if (inner) return inner;
  }
  return null;
}
