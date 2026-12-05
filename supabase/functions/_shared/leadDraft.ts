// The Cratio lead draft: ONE JSON per phone number, built from what the funnel already records (events, bookings,
// down payments, callback requests). The lead is created in Cratio only when the journey ENDS; until then the draft just
// keeps changing as the visitor does.
//
// Pure: no Deno, network or database imports. Nothing in this file talks to Cratio. (SHADOW mode: the sender that will use
// buildCratioRecord() does not exist yet.)

import { callbackTimeLabel } from "./callbackTimes.ts";

export const DRAFT_VERSION = 1;

export type DraftState = "draft" | "ready" | "excluded" | "sending" | "sent" | "failed" | "unclear";
export type EndReason = "booking_paid" | "dp_paid" | "callback_requested" | "thank_you" | "abandoned";
export const END_REASONS: EndReason[] = ["booking_paid", "dp_paid", "callback_requested", "thank_you", "abandoned"];

export type SyncMode = "off" | "shadow" | "live";

export interface FieldLabels {
  contactName: string;
  mobile: string;
  email: string;
  leadDate: string;
  notes: string;
  stage: string;
  leadSource: string;
}

/** The CRM labels (the old API matches fields by label). Contact Name / Mobile / Email / Lead Date are in Cratio's published
 * spec; "Additional Notes" is the tenant's field; Stage / Lead Source are the labels the newer docs use. Overridable. */
export const DEFAULT_LABELS: FieldLabels = {
  contactName: "Contact Name",
  mobile: "Mobile",
  email: "Email",
  leadDate: "Lead Date",
  notes: "Additional Notes",
  stage: "Stage",
  leadSource: "Lead Source",
};

export interface SyncSettings {
  mode: SyncMode;
  waitMinutes: number;
  enabledFrom: string | null;
  labels: FieldLabels;
  /** Cratio stage option name per end reason. EMPTY until Sales confirms the exact names: a missing one is left out, never guessed. */
  stages: Partial<Record<EndReason, string>>;
  leadSource: string | null;
}

export const MIN_WAIT_MINUTES = 5;
export const MAX_WAIT_MINUTES = 24 * 60;

const text = (v: unknown, max = 120): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);

export function readSyncSettings(raw: unknown): SyncSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const mode: SyncMode = v.mode === "shadow" || v.mode === "live" ? v.mode : "off";
  const wait = Number(v.wait_minutes);
  const from = typeof v.enabled_from === "string" && Number.isFinite(Date.parse(v.enabled_from)) ? new Date(v.enabled_from).toISOString() : null;
  const labelsIn = (v.labels && typeof v.labels === "object" ? v.labels : {}) as Record<string, unknown>;
  const labels = { ...DEFAULT_LABELS };
  for (const k of Object.keys(DEFAULT_LABELS) as Array<keyof FieldLabels>) labels[k] = text(labelsIn[k]) ?? DEFAULT_LABELS[k];
  const stagesIn = (v.stages && typeof v.stages === "object" ? v.stages : {}) as Record<string, unknown>;
  const stages: Partial<Record<EndReason, string>> = {};
  for (const r of END_REASONS) {
    const s = text(stagesIn[r]);
    if (s) stages[r] = s;
  }
  return {
    // without a start time nothing is ever drafted (old leads are never replayed)
    mode: from ? mode : "off",
    waitMinutes: Number.isInteger(wait) && wait >= MIN_WAIT_MINUTES && wait <= MAX_WAIT_MINUTES ? wait : 60,
    enabledFrom: from,
    labels,
    stages,
    leadSource: text(v.lead_source),
  };
}

// ───────────────────────── what the funnel recorded ─────────────────────────

export interface EventRow {
  event_name: string;
  occurred_at: string;
  page_path?: string | null;
  properties?: Record<string, unknown> | null;
}
export interface LeadRow {
  id: string;
  name?: string | null;
  email?: string | null;
  phone10: string;
  lead_source?: string | null;
  created_at: string;
  last_activity_at?: string | null;
  locality?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_content?: string | null;
  utm_term?: string | null;
  gclid?: string | null;
}
export interface BookingRow {
  id: string;
  status: string;
  case_type?: string | null;
  course_id?: string | null;
  course_name?: string | null;
  total_amount?: number | string | null;
  installment_mode?: string | null;
  installment1_amount?: number | string | null;
  licence_type?: string | null;
  service_requirement?: string | null;
  qualification?: { licences?: Record<string, { status?: string }>; ownLicence?: boolean } | null;
  rto_lines?: Array<{ code?: string; name?: string }> | null;
  two_wheeler_answer?: { has?: boolean; sameState?: boolean | null } | null;
  location_name?: string | null;
  learner_preferences?: { startDate?: string; flexible?: boolean } | null;
  created_at?: string;
}
export interface ShortageRow {
  id: string;
  payment_status?: string | null;
  service?: string | null;
  licence_type?: string | null;
  course_name?: string | null;
  dp_amount?: number | string | null;
  created_at?: string;
}
export interface CallbackRow {
  reason: string;
  created_at?: string;
  preferred_time?: string | null;
}

export interface DraftSources {
  lead: LeadRow;
  events: EventRow[];
  /** Newest first. */
  bookings: BookingRow[];
  shortages: ShortageRow[];
  callbacks: CallbackRow[];
  /** The course named by the latest course_selected event, looked up by the store (when no booking exists yet). */
  eventCourse?: { id: string; name: string | null; price: number | null; lessons: number | null } | null;
}

const PAID_STATUSES = ["confirmed", "payment_completed"];
const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

export interface Draft {
  v: number;
  phone10: string;
  name: string;
  email: string;
  /** Did this person go through the booking funnel (as opposed to another form on the website)? Only they get a lead from here. */
  funnel: boolean;
  lead: { id: string; firstSeenAt: string; lastActivityAt: string };
  attribution: { source: string | null; medium: string | null; campaign: string | null; content: string | null; term: string | null; gclid: string | null };
  journey: {
    lastStep: string | null;
    steps: string[];
    location: string | null;
    serviceable: boolean | null;
    outOfZone: boolean;
    licence4W: "dl" | "ll" | "none" | null;
    twoWheeler: { has: boolean | null; sameState: boolean | null };
    path: "classes" | "licence_first" | "own_ll" | "down_payment" | "callback" | null;
  };
  selections: {
    course: { id: string | null; name: string | null; price: number | null; lessons: number | null } | null;
    licenceService: "LL_DL" | "LL" | "OWN_LL" | null;
    startDate: string | null;
  };
  payment: { status: "none" | "dp_paid" | "paid"; bookingId: string | null; amount: number | null };
  callback: { requested: boolean; reasons: string[]; preferredTime: string | null };
}

function lastOf<T>(items: T[], pick: (t: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (pick(items[i])) return items[i];
  return undefined;
}

/**
 * True when the visitor's LAST decisive step was the "we are not in your area" page (so no lead is made for them):
 * the later of {not-in-area page, schedule / review / down-payment page} is the not-in-area page.
 */
export function wentOutOfZone(events: EventRow[]): boolean {
  const key = (e: EventRow) => str(e.properties?.page_key);
  const last = lastOf(events, (e) => e.event_name === "page_viewed" && ["booking_not_in_zone", "booking_schedule", "booking_review", "booking_down_payment"].includes(key(e)));
  return !!last && key(last) === "booking_not_in_zone";
}

/**
 * Is this lead a visitor of the booking funnel? `lead_source = funnel_entry` marks them at sign-up, but a later capture of the
 * same person can overwrite it with NULL, so the booking pages they viewed (or a booking / down payment / callback) count too.
 */
export function isFunnelLead(src: DraftSources): boolean {
  return (
    src.lead.lead_source === "funnel_entry" ||
    src.events.some((e) => e.event_name === "page_viewed" && str(e.properties?.page_key).startsWith("booking_")) ||
    src.bookings.length > 0 ||
    src.shortages.length > 0 ||
    src.callbacks.length > 0
  );
}

export function buildDraft(src: DraftSources): Draft {
  const { lead, events } = src;
  const pages = events.filter((e) => e.event_name === "page_viewed").map((e) => str(e.properties?.page_key)).filter(Boolean);
  const steps: string[] = [];
  for (const p of pages) if (steps[steps.length - 1] !== p) steps.push(p);
  const loc = lastOf(events, (e) => e.event_name === "location_entered");
  const dlEvent = lastOf(events, (e) => e.event_name === "dl_status_selected");
  const booking = src.bookings.find((b) => PAID_STATUSES.includes(b.status)) ?? src.bookings[0] ?? null;
  const paidBooking = src.bookings.find((b) => PAID_STATUSES.includes(b.status)) ?? null;
  const paidDp = src.shortages.find((s) => s.payment_status === "paid") ?? null;

  const qualStatus = booking?.qualification?.licences?.["4W"]?.status;
  const dlFromEvent = /^4W_(dl|ll|none)$/.exec(str(dlEvent?.properties?.dl_status));
  const licence4W = (["dl", "ll", "none"].includes(str(qualStatus)) ? str(qualStatus) : dlFromEvent ? dlFromEvent[1] : null) as Draft["journey"]["licence4W"];

  const ownLl = booking?.qualification?.ownLicence === true;
  const codes = (booking?.rto_lines ?? []).map((l) => str(l.code));
  const licenceService: Draft["selections"]["licenceService"] = ownLl ? "OWN_LL" : codes.includes("rto_4w_ll_dl") ? "LL_DL" : codes.includes("rto_4w_ll") ? "LL" : null;

  const callbackReasons = [...new Set(src.callbacks.map((c) => c.reason))];
  let path: Draft["journey"]["path"] = null;
  if (callbackReasons.length > 0 && !paidBooking && !paidDp) path = "callback";
  else if (ownLl) path = "own_ll";
  else if (paidDp) path = "down_payment";
  else if (booking && licence4W === "none") path = "licence_first";
  else if (booking || licence4W === "dl" || licence4W === "ll") path = "classes";

  const twoWheeler = booking?.two_wheeler_answer;
  const course =
    booking && (booking.course_id || booking.course_name)
      ? { id: booking.course_id ?? null, name: booking.course_name ?? null, price: null as number | null, lessons: null as number | null }
      : src.eventCourse
        ? { id: src.eventCourse.id, name: src.eventCourse.name, price: src.eventCourse.price, lessons: src.eventCourse.lessons }
        : paidDp?.course_name
          ? { id: null, name: paidDp.course_name, price: null, lessons: null }
          : null;
  if (course && src.eventCourse && course.id && course.id === src.eventCourse.id) {
    course.price = src.eventCourse.price;
    course.lessons = src.eventCourse.lessons;
    course.name = course.name ?? src.eventCourse.name;
  }

  const amount = paidBooking ? (paidBooking.installment_mode === "first_half" ? num(paidBooking.installment1_amount) : num(paidBooking.total_amount)) : paidDp ? num(paidDp.dp_amount) : null;

  return {
    v: DRAFT_VERSION,
    phone10: lead.phone10,
    name: str(lead.name),
    email: str(lead.email),
    funnel: isFunnelLead(src),
    lead: { id: lead.id, firstSeenAt: lead.created_at, lastActivityAt: str(lead.last_activity_at) || lead.created_at },
    attribution: { source: lead.utm_source ?? null, medium: lead.utm_medium ?? null, campaign: lead.utm_campaign ?? null, content: lead.utm_content ?? null, term: lead.utm_term ?? null, gclid: lead.gclid ?? null },
    journey: {
      lastStep: steps[steps.length - 1] ?? null,
      steps: steps.slice(-12),
      location: str(loc?.properties?.locality) || str(loc?.properties?.area_name) || booking?.location_name || str(lead.locality) || null,
      serviceable: typeof loc?.properties?.serviceable === "boolean" ? (loc.properties.serviceable as boolean) : null,
      outOfZone: wentOutOfZone(events),
      licence4W,
      twoWheeler: { has: typeof twoWheeler?.has === "boolean" ? twoWheeler.has : null, sameState: typeof twoWheeler?.sameState === "boolean" ? twoWheeler.sameState : null },
      path,
    },
    selections: { course, licenceService, startDate: booking?.learner_preferences?.startDate ?? null },
    payment: { status: paidBooking ? "paid" : paidDp ? "dp_paid" : "none", bookingId: paidBooking?.id ?? null, amount },
    callback: { requested: callbackReasons.length > 0, reasons: callbackReasons, preferredTime: src.callbacks.map((c) => c.preferred_time).filter((t): t is string => typeof t === "string" && t !== "").pop() ?? null },
  };
}

// ───────────────────────── when does the journey end? ─────────────────────────

export interface Decision {
  state: "draft" | "ready" | "excluded";
  endReason: EndReason | null;
}

/**
 * The state of a draft now.
 *   excluded : the visitor ended on the "not in your area" page and never paid or asked for a call (no lead, by decision)
 *   ready    : the journey ended: payment / down payment / callback request / thank-you page, or the visitor went quiet
 *   draft    : still in progress
 * Priority when several apply: a paid booking, then a paid down payment, a callback request, the thank-you page, quiet.
 */
export function decide(src: DraftSources, draft: Draft, settings: Pick<SyncSettings, "waitMinutes">, now: Date): Decision {
  // Not a funnel visitor (another form on the website): never a lead from here.
  if (!draft.funnel) return { state: "excluded", endReason: null };
  if (draft.payment.status === "paid") return { state: "ready", endReason: "booking_paid" };
  if (draft.payment.status === "dp_paid") return { state: "ready", endReason: "dp_paid" };
  if (draft.callback.requested) return { state: "ready", endReason: "callback_requested" };
  if (draft.journey.outOfZone) return { state: "excluded", endReason: null };
  if (src.events.some((e) => e.event_name === "page_viewed" && str(e.properties?.page_key) === "booking_success")) return { state: "ready", endReason: "thank_you" };
  const last = Date.parse(draft.lead.lastActivityAt);
  if (Number.isFinite(last) && now.getTime() - last >= settings.waitMinutes * 60_000) return { state: "ready", endReason: "abandoned" };
  return { state: "draft", endReason: null };
}

// ───────────────────────── the record the sender will send ─────────────────────────

const REASON_TEXT: Record<EndReason, string> = {
  booking_paid: "Paid in full",
  dp_paid: "Down payment paid",
  callback_requested: "Asked for a call back",
  thank_you: "Reached the thank-you page",
  abandoned: "Left the website without paying",
};
const LICENCE_TEXT = { dl: "has a 4W driving licence", ll: "has a 4W learner's licence", none: "has no 4W licence" } as const;
const SERVICE_TEXT = { LL_DL: "4W LL+DL", LL: "4W LL only", OWN_LL: "bringing their own LL" } as const;

/** The readable note for Sales: only what is actually in the draft. */
export function buildNote(draft: Draft, reason: EndReason): string {
  const lines = [`Website funnel: ${REASON_TEXT[reason]}.`];
  const j = draft.journey;
  if (j.licence4W) lines.push(`Customer ${LICENCE_TEXT[j.licence4W]}.`);
  if (j.twoWheeler.has !== null) lines.push(`2W licence: ${j.twoWheeler.has ? "yes" : "no"}${j.twoWheeler.sameState === false ? " (another state)" : ""}.`);
  if (j.location) lines.push(`Location: ${j.location}.`);
  const c = draft.selections.course;
  if (c?.name) lines.push(`Course: ${c.name}${c.price != null ? ` (Rs ${Math.round(c.price)})` : ""}.`);
  if (draft.selections.licenceService) lines.push(`Licence service: ${SERVICE_TEXT[draft.selections.licenceService]}.`);
  if (draft.selections.startDate) lines.push(`Preferred start: ${draft.selections.startDate}.`);
  if (draft.payment.status !== "none" && draft.payment.amount != null) lines.push(`${draft.payment.status === "paid" ? "Paid" : "Down payment"}: Rs ${Math.round(draft.payment.amount)}.`);
  if (draft.callback.reasons.includes("2w_other_state")) lines.push("Asked for a call back (2W licence from another state).");
  if (draft.callback.reasons.includes("no_preferred_slot")) lines.push("Asked for a call back: not getting the preferred slot.");
  if (draft.callback.requested && !draft.callback.reasons.some((r) => r === "2w_other_state" || r === "no_preferred_slot")) lines.push("Asked for a call back.");
  if (draft.callback.preferredTime) lines.push(`Preferred time to call: ${callbackTimeLabel(draft.callback.preferredTime) ?? draft.callback.preferredTime}.`);
  if (reason === "abandoned" && j.lastStep) lines.push(`Last step: ${j.lastStep}.`);
  return lines.join(" ").slice(0, 1500);
}

function istDate(iso: string): string {
  const t = Date.parse(iso);
  return new Date((Number.isFinite(t) ? t : 0) + 330 * 60_000).toISOString().slice(0, 10);
}

export interface CratioRecord {
  record: Record<string, string>;
  /** What is not set yet because it is not configured (so a shadow report shows what is still needed). */
  missing: string[];
}

/** The record for the Cratio API (fields keyed by CRM label). Empty values are left out; unconfigured names are never guessed. */
export function buildCratioRecord(draft: Draft, reason: EndReason, settings: Pick<SyncSettings, "labels" | "stages" | "leadSource">): CratioRecord {
  const L = settings.labels;
  const record: Record<string, string> = {};
  const set = (label: string, value: string | null | undefined) => {
    if (value != null && String(value).trim() !== "") record[label] = String(value);
  };
  set(L.contactName, draft.name || `Website visitor ${draft.phone10.slice(-4)}`);
  set(L.mobile, draft.phone10);
  set(L.email, draft.email);
  set(L.leadDate, istDate(draft.lead.firstSeenAt));
  set(L.notes, buildNote(draft, reason));
  const missing: string[] = [];
  const stage = settings.stages[reason];
  if (stage) set(L.stage, stage);
  else missing.push(`stage:${reason}`);
  if (settings.leadSource) set(L.leadSource, settings.leadSource);
  else missing.push("lead_source");
  return { record, missing };
}

/** A short stable fingerprint, to tell whether what we would send has changed. */
export function stableHash(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  const s = JSON.stringify(sorted(value));
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    a = Math.imul(a ^ s.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + s.charCodeAt(i), 0x9e3779b1) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}
