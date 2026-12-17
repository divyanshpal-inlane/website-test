// The Cratio lead draft: ONE JSON per phone number, built from what the funnel already records (events, bookings,
// down payments, callback requests). The lead is created in Cratio only when the journey ENDS; until then the draft just
// keeps changing as the visitor does.
//
// Pure: no Deno, network or database imports. Nothing in this file talks to Cratio. (SHADOW mode: the sender that will use
// buildCratioRecord() does not exist yet.)

import { depositPoint, pin, pickupLabel, type Pickup } from "./cratioPickup.ts";
import { callbackTimeLabel } from "./callbackTimes.ts";

export const DRAFT_VERSION = 7;

export type DraftState = "draft" | "ready" | "excluded" | "sending" | "sent" | "failed" | "unclear";
/**
 * How a journey ended. The first group ends at once; the "quiet" group is decided once the visitor has been inactive for the wait
 * time, and says WHERE they stopped (so Sales can tell a visitor who left at the payment page from one who left at the start).
 */
import { firstPayment, PAID_BOOKING_STATUSES, PAID_DP_STATUSES } from "./funnelPurchase.ts";

export type EndReason =
  | "booking_paid" | "dp_paid" | "callback_requested" | "no_slot" | "expert_requested" | "payment_failed" | "thank_you"
  | "abandoned" | "left_early" | "left_at_payment" | "slots_taken" | "dp_not_paid" | "outside_area";
export const END_REASONS: EndReason[] = [
  "booking_paid", "dp_paid", "callback_requested", "no_slot", "expert_requested", "payment_failed", "thank_you",
  "abandoned", "left_early", "left_at_payment", "slots_taken", "dp_not_paid", "outside_area",
];
/** Reasons grouped for the Notes wording. Stage selection uses completion time and the payment lock. */
export const REASON_RANK: Record<EndReason, number> = {
  abandoned: 1, left_early: 1, left_at_payment: 1, slots_taken: 1, dp_not_paid: 1, outside_area: 1,
  callback_requested: 2, no_slot: 2, expert_requested: 2, payment_failed: 2,
  dp_paid: 3,
  booking_paid: 4, thank_you: 4,
};
/** Which kind of customer a lead is about (decides the scope of the sender and the test stage name). */
export type Segment = "dl" | "ll" | "none" | "unknown" | "outside";
export const SEGMENTS: Segment[] = ["dl", "ll", "none", "unknown", "outside"];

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

/**
 * The sender (the `cratio-lead-send` function, separate from the draft sync): OFF unless enabled here. It only ever sends
 * drafts of customers who hold a 4W DL / LL (`cases`), and only for phone numbers that start with one of `phonePrefixes`
 * (an EMPTY list sends nobody: it is how the test phase is kept away from real customers) or, once `all_phones` is true, for
 * every such customer (go-live). The same scope decides who the draft sender OWNS: see leadOwnership.ts. `stage` is the Cratio stage name
 * used for every end reason while Sales has not given the real ones. `dryRun` builds and logs the record but posts nothing.
 */
export interface SendSettings {
  enabled: boolean;
  dryRun: boolean;
  cases: Segment[];
  /** Send a lead again when a customer already sent as "left" later pays or asks for help (the webhook can only create, so Sales sees an UPDATE lead). */
  upgradeResend: boolean;
  /**
   * true = the Cratio webhook UPDATES the existing lead when the same Mobile Number is posted again (confirmed with Cratio).
   * Then a customer already sent as a callback who later pays is sent again with the new stage and prices. false (default) = the
   * webhook only creates, so a second post would be a duplicate lead and the update is held until the REST API is configured.
   */
  webhookUpdatesExisting: boolean;
  phonePrefixes: string[];
  /** true = every customer in `cases` (the go-live switch). Without it only `phonePrefixes` are in scope. */
  allPhones: boolean;
  stage: string | null;
  /** Which function secret holds the webhook URL (null = the sender's default). */
  webhookEnv: string | null;
  maxAttempts: number;
  /** Overrides of the JSON -> lead rules (leadMapping.ts): "field": "template", or null to stop sending a field. */
  mapping: Record<string, string | null>;
}

export const DEFAULT_SEND_SETTINGS: SendSettings = { enabled: false, dryRun: false, cases: [], upgradeResend: true, webhookUpdatesExisting: false, phonePrefixes: [], allPhones: false, stage: null, webhookEnv: null, maxAttempts: 4, mapping: {} };

function readMappingOverrides(raw: unknown): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9 _.-]{1,60}$/.test(k)) continue;
    if (v === null) out[k] = null;
    else if (typeof v === "string" && v.length <= 500) out[k] = v;
  }
  return out;
}

export function readSendSettings(raw: unknown): SendSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const cases = (Array.isArray(v.cases) ? v.cases : []).filter((c): c is Segment => SEGMENTS.includes(c as Segment));
  const prefixes = (Array.isArray(v.phone_prefixes) ? v.phone_prefixes : []).filter((p): p is string => typeof p === "string" && /^\d{3,10}$/.test(p));
  const attempts = Number(v.max_attempts);
  const env = typeof v.webhook_env === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(v.webhook_env) ? v.webhook_env : null;
  return {
    enabled: v.enabled === true,
    dryRun: v.dry_run === true,
    cases: [...new Set(cases)],
    upgradeResend: v.upgrade_resend !== false,
    webhookUpdatesExisting: v.webhook_updates_existing === true,
    phonePrefixes: [...new Set(prefixes)],
    allPhones: v.all_phones === true,
    stage: text(v.stage),
    webhookEnv: env,
    maxAttempts: Number.isInteger(attempts) && attempts >= 1 && attempts <= 10 ? attempts : DEFAULT_SEND_SETTINGS.maxAttempts,
    mapping: readMappingOverrides(v.mapping),
  };
}

export interface SyncSettings {
  mode: SyncMode;
  waitMinutes: number;
  enabledFrom: string | null;
  labels: FieldLabels;
  /** Cratio stage option name per end reason. EMPTY until Sales confirms the exact names: a missing one is left out, never guessed. */
  stages: Record<string, string>;
  leadSource: string | null;
  send: SendSettings;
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
  // a stage per end reason ("abandoned"), or per kind of customer + reason ("dl.abandoned", "existing.booking_paid")
  const stages: Record<string, string> = {};
  for (const [k, val] of Object.entries(stagesIn)) {
    const [a, b] = k.split(".");
    const okReason = (x: string | undefined) => !!x && END_REASONS.includes(x as EndReason);
    const ok = b === undefined ? okReason(a) : okReason(b) && (SEGMENTS.includes(a as Segment) || a === "existing");
    const s = text(val);
    if (ok && s) stages[k] = s;
  }
  return {
    // without a start time nothing is ever drafted (old leads are never replayed)
    mode: from ? mode : "off",
    waitMinutes: Number.isInteger(wait) && wait >= MIN_WAIT_MINUTES && wait <= MAX_WAIT_MINUTES ? wait : 60,
    enabledFrom: from,
    labels,
    stages,
    leadSource: text(v.lead_source),
    send: readSendSettings(v.send),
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
  hold_started_at?: string | null;
  holdActive?: boolean;
  id: string;
  learner_id?: string;
  status: string;
  case_type?: string | null;
  course_id?: string | null;
  course_name?: string | null;
  course_price?: number | string | null;
  total_amount?: number | string | null;
  paid_at?: string | null;
  payment_id?: string | null;
  gateway_reference?: string | null;
  updated_at?: string;
  installment_mode?: string | null;
  installment1_amount?: number | string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
  licence_type?: string | null;
  service_requirement?: string | null;
  qualification?: { licences?: Record<string, { status?: string }>; ownLicence?: boolean } | null;
  rto_lines?: Array<{ code?: string; name?: string }> | null;
  payment_enrollment_id?: string | null;
  two_wheeler_answer?: { has?: boolean; sameState?: boolean | null } | null;
  location_name?: string | null;
  learner_preferences?: { startDate?: string; flexible?: boolean; cells?: Array<{ day?: number; band?: string }> } | null;
  created_at?: string;
}
import { licenceServiceForCodes } from "./cratioServiceType.ts";
import { purchasedRtoCodes } from "./llServices.ts";

export interface ShortageRow {
  location_label?: string | null;
  /** The enrollment Ops schedules this deposit customer on (from funnel_dp_payments). */
  enrollment_id?: string | null;
  licence?: { serviceCode?: string | null } | null;
  id: string;
  payment_status?: string | null;
  paid_at?: string | null;
  service?: string | null;
  licence_type?: string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
  course_name?: string | null;
  dp_amount?: number | string | null;
  course_price?: number | string | null;
  quoted_total?: number | string | null;
  payment_id?: string | null;
  created_at?: string;
}
export interface CallbackRow {
  answers?: { booking_context?: { courseId?: string; startDate?: string } } | null;
  reason: string;
  created_at?: string;
  preferred_time?: string | null;
  updated_at?: string | null;
}

export interface DraftSources {
  /** The latest server quote the customer saw (course + licence services). */
  quotedOffer?: number | null;
  pickup?: Pickup | null;
  lead: LeadRow;
  events: EventRow[];
  /** Newest first. */
  bookings: BookingRow[];
  shortages: ShortageRow[];
  callbacks: CallbackRow[];
  /** This phone already belonged to a Lane learner before the visitor filled the funnel form (a returning customer). */
  existingCustomer?: boolean;
  /** Other mobile numbers that gave the same email (the same person with another number). */
  otherNumbers?: string[];
  /** The lessons of the visitor's bookings (Schedule rows): 'tentative' while Ops has not approved, 'booked' after. */
  lessons?: Array<{ booking_id?: string | null; date: string; start_time: string; status: string; instructor_name?: string | null }>;
  /** The lessons of a deposit customer's enrollment (Schedule rows by enrollment_id). Empty until Ops assigns an instructor. */
  dpLessons?: Array<{ enrollment_id?: string | null; booking_id?: string | null; date: string; start_time: string; status: string; instructor_name?: string | null }>;
  /** Ops decisions on the visitor's bookings (funnel_review_decisions), newest first. */
  decisions?: Array<{ booking_id?: string | null; decision: string; reason?: string | null; decided_at?: string | null }>;
  /** The course named by the latest course_selected event, looked up by the store (when no booking exists yet). */
  eventCourse?: { id: string; name: string | null; price: number | null; lessons: number | null } | null;
}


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
  tracking?: {
    events: Array<{ at: string; action: string; step: string | null; details: Record<string, unknown> }>;
    dropOff: string | null;
  };
  journey: {
    lastStep: string | null;
    steps: string[];
    location: string | null;
    serviceable: boolean | null;
    outOfZone: boolean;
    /** Where the customer wants to be picked up (from their booking or down payment), for Cratio's Latitude / Longitude. */
    coords: { lat: number | null; lng: number | null };
    licence4W: "dl" | "ll" | "none" | null;
    twoWheeler: { has: boolean | null; sameState: boolean | null };
    path: "classes" | "licence_first" | "own_ll" | "down_payment" | "callback" | null;
    /** Which kind of customer: the licence answer, "outside" (not in our area, no licence answer) or "unknown" (left before the licence question). */
    segment: Segment;
  };
  /** What we already know about this person from before. */
  customer: { existing: boolean; otherNumbers: string[] };
  selections: {
    course: { id: string | null; name: string | null; price: number | null; lessons: number | null } | null;
    licenceService: "LL_DL" | "LL" | "OWN_LL" | null;
    startDate: string | null;
    /** The full course + licence quote the customer was shown (null when unknown). */
    quotedTotal: number | null;
    /** The days and times the customer said they are free (from the booking). */
    preferences: { startDate: string | null; flexible: boolean; days: string[]; times: string[] } | null;
    /** The classes the scheduler proposed / Ops approved. */
    schedule: { lessonCount: number; first: { date: string; startTime: string } | null; state: "held" | "booked"; instructor?: string | null } | null;
  };
  payment: {
    status: "none" | "dp_paid" | "paid";
    bookingId: string | null;
    shortageId?: string;
    /** What was paid now. */
    amount: number | null;
    mode: "full" | "first_half" | null;
    total: number | null;
    dueLater: number | null;
  };
  /** Ops' decision on the paid booking (Schedule management > Web funnel requests). */
  ops: { decision: "approved" | "rejected"; reason: string | null; decidedAt: string | null } | null;
  /** Things the visitor ran into, read from the recorded events (each can end the journey; see decide()). */
  signals: { availabilityProblem: "none" | "slots_no_date" | null; expertRequested: boolean; paymentFailed: boolean; slotsTaken: boolean; dpNotPaid: boolean; /** The city of a visitor who asked to be told when we start there ("waitlist · Mumbai"), else null. */ waitlist: string | null };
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
/** The city the visitor asked to be told about, from the last waitlist_joined event. */
function waitlistCity(events: EventRow[]): string | null {
  const e = lastOf(events, (x) => x.event_name === "waitlist_joined");
  if (!e) return null;
  return str(e.properties?.city) || "your area";
}

/** The proposed schedule of one purchase's lessons, or null when it has none yet. */
function scheduleOf(rows: Array<{ date: string; start_time: string; status: string; instructor_name?: string | null }>): Draft["selections"]["schedule"] {
  if (!rows.length) return null;
  const sorted = [...rows].sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));
  return {
    lessonCount: rows.length,
    first: { date: sorted[0].date, startTime: sorted[0].start_time },
    state: rows.some((l) => str(l.status).toLowerCase() !== "booked") ? "held" : "booked",
    instructor: sorted.find((l) => l.instructor_name?.trim())?.instructor_name?.trim() || null,
  };
}

export function depositSchedule(enrollmentId: string | null | undefined, lessons: DraftSources["dpLessons"]) {
  if (!enrollmentId) return null;
  return scheduleOf((lessons ?? []).filter((lesson) => lesson.enrollment_id === enrollmentId &&
    ["booked", "tentative", "pending_payment"].includes(str(lesson.status).toLowerCase())));
}

/** The last of the given pages the visitor viewed. */
function lastPage(events: EventRow[], keys: string[]): string | null {
  const e = lastOf(events, (x) => x.event_name === "page_viewed" && keys.includes(str(x.properties?.page_key)));
  return e ? str(e.properties?.page_key) : null;
}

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

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const BAND_NAMES: Record<string, string> = { "6-9": "6–9 AM", "9-12": "9 AM–12 PM", "12-15": "12–3 PM", "15-18": "3–6 PM", "18-21": "6–9 PM", "21-23": "9–11 PM" };

/** The scheduler's "no slot" / "not from your start date" message (event availability_problem) that is still the last word: it stops counting once the visitor reaches the review page. */
function availabilitySignal(events: EventRow[]): Draft["signals"]["availabilityProblem"] {
  const problem = lastOf(events, (e) => e.event_name === "availability_problem");
  if (!problem) return null;
  const reviewedAfter = events.some((e) => e.event_name === "page_viewed" && ["booking_review", "booking_down_payment"].includes(str(e.properties?.page_key)) && e.occurred_at > problem.occurred_at);
  if (reviewedAfter) return null;
  return str(problem.properties?.scenario) === "slots_no_date" ? "slots_no_date" : "none";
}

export function buildDraft(src: DraftSources): Draft {
  const { lead, events } = src;
  const pages = events.filter((e) => e.event_name === "page_viewed").map((e) => str(e.properties?.page_key)).filter(Boolean);
  const steps: string[] = [];
  for (const p of pages) if (steps[steps.length - 1] !== p) steps.push(p);
  const loc = lastOf(events, (e) => e.event_name === "location_entered");
  const dlEvent = lastOf(events, (e) => e.event_name === "dl_status_selected");
  const winner = firstPayment([
    ...src.bookings.filter((b) => PAID_BOOKING_STATUSES.includes(b.status))
      .map((b) => ({ at: b.paid_at ?? b.updated_at ?? b.created_at ?? "", id: b.id, booking: b, dp: null })),
    ...src.shortages.filter((s) => PAID_DP_STATUSES.includes(s.payment_status ?? ""))
      .map((s) => ({ at: s.paid_at ?? s.created_at ?? "", id: s.id, booking: null, dp: s })),
  ]);
  const paidBooking = winner?.booking ?? null;
  const paidDp = winner?.dp ?? null;
  const booking = paidBooking ?? (paidDp ? null : src.bookings[0] ?? null);

  // Paid records own their pickup. A service-area name is not the address.
  // Before payment the visitor can still move the pin after a failed checkout.
  const current = !winner ? src.pickup : null;
  const latestShortage = !winner && !booking && !current
    ? [...src.shortages].sort((a, b) => str(b.created_at).localeCompare(str(a.created_at)))[0] : null;
  const point = current ?? (paidDp ? depositPoint(paidDp, src.pickup) : booking ?? latestShortage);
  const selectedLabel = pickupLabel(current?.label) || pickupLabel(paidDp?.location_label) ||
    pickupLabel(booking?.location_name) || pickupLabel(latestShortage?.location_label);
  // Legacy rows with only a pin must not take a label from a later unrelated search.
  const coords = pin(point);
  const location = selectedLabel || (coords.lat == null
    ? str(loc?.properties?.locality) || str(lead.locality) || str(loc?.properties?.area_name) || null : null);

  const qualStatus = booking?.qualification?.licences?.["4W"]?.status;
  const dlFromEvent = /^4W_(dl|ll|none)$/.exec(str(dlEvent?.properties?.dl_status));
  const dpLicence = paidDp?.licence_type?.toLowerCase() ?? (paidDp?.service === "CLASSES_AND_RTO" ? "none" : null);
  const bookingLicence = booking?.licence_type === "DL" ? "dl" : booking?.licence_type === "LL" ? "ll" : null;
  const licence4W = (["dl", "ll", "none"].includes(str(qualStatus)) ? str(qualStatus) : bookingLicence ?? dpLicence ?? dlFromEvent?.[1] ?? null) as Draft["journey"]["licence4W"];

  const ownLl = booking?.qualification?.ownLicence === true || src.callbacks.some((c) => c.reason === "own_ll");
  const codes = purchasedRtoCodes(booking?.rto_lines) ?? [];
  const licenceService = ownLl ? "OWN_LL" : licenceServiceForCodes(paidDp?.service === "CLASSES_AND_RTO" ? [paidDp.licence?.serviceCode] : codes);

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
      ? { id: booking.course_id ?? null, name: booking.course_name ?? null, price: num(booking.course_price), lessons: null as number | null }
      : paidDp
        ? (paidDp.course_name ? { id: null, name: paidDp.course_name, price: num(paidDp.course_price), lessons: null } : null)
        : src.eventCourse ?? null;
  if (course && src.eventCourse && course.id && course.id === src.eventCourse.id) {
    course.price = src.eventCourse.price;
    course.lessons = src.eventCourse.lessons;
    course.name = course.name ?? src.eventCourse.name;
  }

  const amount = paidBooking ? (paidBooking.installment_mode === "first_half" ? num(paidBooking.installment1_amount) : num(paidBooking.total_amount)) : paidDp ? num(paidDp.dp_amount) : null;
  const total = paidBooking ? num(paidBooking.total_amount) : num(paidDp?.quoted_total);
  const mode: Draft["payment"]["mode"] = paidBooking ? (paidBooking.installment_mode === "first_half" ? "first_half" : "full") : null;

  const prefs = booking?.learner_preferences ?? null;
  const cells = Array.isArray(prefs?.cells) ? prefs.cells : [];
  const preferences: Draft["selections"]["preferences"] =
    prefs && (prefs.startDate || prefs.flexible || cells.length)
      ? {
          startDate: prefs.startDate ?? null,
          flexible: prefs.flexible === true,
          days: [...new Set(cells.map((c) => c.day).filter((d): d is number => typeof d === "number" && d >= 0 && d <= 6))].sort((a, b) => a - b).map((d) => DAY_NAMES[d]),
          times: [...new Set(cells.map((c) => str(c.band)).filter((b) => BAND_NAMES[b]))].sort((a, b) => Object.keys(BAND_NAMES).indexOf(a) - Object.keys(BAND_NAMES).indexOf(b)).map((b) => BAND_NAMES[b]),
        }
      : null;

  const bookingPin = pin(booking);
  const samePickup = !current || (bookingPin.lat != null && bookingPin.lng != null &&
    Math.abs(bookingPin.lat - current.latitude) <= 0.000001 && Math.abs(bookingPin.lng - current.longitude) <= 0.000001);
  const own = (r: { booking_id?: string | null }) => samePickup && !!booking && r.booking_id === booking.id;
  const lessons = (src.lessons ?? []).filter(own).filter((l) => {
    const status = str(l.status).toLowerCase();
    return status === "booked" || status === "tentative" ||
      (status === "pending_payment" && (!!paidBooking || booking?.holdActive === true));
  });
  // A deposit customer has no booking yet: the instructor comes from the lessons of
  // their own enrollment (funnel_dp_payments.enrollment_id -> Schedule.enrollment_id).
  const completed = paidBooking ? (src.lessons ?? []).filter(own).filter(l => str(l.status).toLowerCase() === "completed") : [];
  const schedule = scheduleOf(lessons) ?? scheduleOf(completed.map(l => ({ ...l, status: "booked" })))
    ?? depositSchedule(paidDp?.enrollment_id, src.dpLessons);

  const decisionRow = (src.decisions ?? []).find((d) => !d.booking_id || d.booking_id === booking?.id);
  const ops: Draft["ops"] = decisionRow && ["approved", "rejected"].includes(str(decisionRow.decision)) ? { decision: str(decisionRow.decision) as "approved" | "rejected", reason: decisionRow.reason ? str(decisionRow.reason) : null, decidedAt: decisionRow.decided_at ?? null } : null;

  const timeline = [
    { at: lead.created_at, action: "Funnel entry", step: null, details: {} },
    ...events.map((event) => ({
      at: event.occurred_at,
      action: event.event_name,
      step: str(event.properties?.page_key) || event.page_path || null,
      details: event.properties ?? {},
    })),
    ...src.callbacks.flatMap((callback) => [
      { at: callback.created_at ?? lead.created_at, action: "Callback requested", step: null, details: { reason: callback.reason } },
      ...(callback.preferred_time ? [{ at: callback.updated_at ?? callback.created_at ?? lead.created_at, action: "Callback time selected", step: null, details: { preferredTime: callback.preferred_time } }] : []),
    ]),
    ...src.bookings.filter((row) => PAID_BOOKING_STATUSES.includes(row.status)).map((row) => ({
      at: row.paid_at ?? row.updated_at ?? row.created_at ?? lead.created_at, action: "Booking payment completed", step: null,
      details: { bookingId: row.id, course: row.course_name, amount: row.installment_mode === "first_half" ? row.installment1_amount : row.total_amount, paymentType: row.installment_mode, paymentId: row.payment_id, paymentReference: row.gateway_reference, services: row.rto_lines, schedule: src.lessons?.filter((lesson) => lesson.booking_id === row.id) },
    })),
    ...src.shortages.filter((row) => PAID_DP_STATUSES.includes(row.payment_status ?? "")).map((row) => ({
      at: row.paid_at ?? row.created_at ?? lead.created_at, action: "Deposit paid", step: null,
      details: { reservationId: row.id, amount: row.dp_amount, course: row.course_name, service: row.service, paymentId: row.payment_id },
    })),
  ];
  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  return {
    v: DRAFT_VERSION,
    tracking: { events: timeline, dropOff: null },
    phone10: lead.phone10,
    name: str(lead.name),
    email: str(lead.email),
    funnel: isFunnelLead(src),
    lead: { id: lead.id, firstSeenAt: lead.created_at, lastActivityAt: str(lead.last_activity_at) || lead.created_at },
    attribution: { source: lead.utm_source ?? null, medium: lead.utm_medium ?? null, campaign: lead.utm_campaign ?? null, content: lead.utm_content ?? null, term: lead.utm_term ?? null, gclid: lead.gclid ?? null },
    journey: {
      lastStep: steps[steps.length - 1] ?? null,
      steps: steps.slice(-12),
      location,
      serviceable: typeof loc?.properties?.serviceable === "boolean" ? (loc.properties.serviceable as boolean) : null,
      outOfZone: wentOutOfZone(events),
      coords,
      licence4W,
      twoWheeler: { has: typeof twoWheeler?.has === "boolean" ? twoWheeler.has : null, sameState: typeof twoWheeler?.sameState === "boolean" ? twoWheeler.sameState : null },
      path,
      segment: licence4W ?? (wentOutOfZone(events) ? "outside" : "unknown"),
    },
    customer: { existing: src.existingCustomer === true, otherNumbers: [...new Set(src.otherNumbers ?? [])].slice(0, 5) },
    selections: { course, licenceService, quotedTotal: src.quotedOffer ?? null, startDate: booking?.learner_preferences?.startDate ?? src.callbacks[0]?.answers?.booking_context?.startDate ?? null, preferences, schedule },
    payment: { status: paidBooking ? "paid" : paidDp ? "dp_paid" : "none", bookingId: paidBooking?.id ?? null, ...(paidDp ? { shortageId: paidDp.id } : {}), amount, mode, total, dueLater: total != null && amount != null && mode === "first_half" ? Math.max(0, total - amount) : mode === "full" ? 0 : null },
    ops,
    signals: {
      availabilityProblem: availabilitySignal(events),
      expertRequested: events.some((e) => e.event_name === "expert_contact_requested"),
      paymentFailed: events.some((e) => e.event_name === "payment_failed"),
      slotsTaken: lastPage(events, ["booking_error", "booking_schedule", "booking_review", "booking_down_payment", "booking_success"]) === "booking_error",
      waitlist: waitlistCity(events),
      dpNotPaid: !paidDp && (events.some((e) => e.event_name === "priority_hold_declined") || lastPage(events, ["booking_schedule", "booking_review", "booking_down_payment", "booking_success"]) === "booking_down_payment"),
    },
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
 *   excluded : not a visitor of the booking funnel (another form on the website)
 *   ready    : the journey ended: payment / down payment / callback request / thank-you page, or the visitor went quiet
 *   draft    : still in progress
 * Priority when several apply: a paid booking, then a paid down payment, a callback request, the thank-you page, quiet.
 */
/** Where a visitor who went quiet stopped. Every one of these is a lead; the reason only tells Sales where to pick up. */
/**
 * Callback reasons where no payment can be taken. "No 4W licence + a 2W licence from another state" and "I'll get my own LL" qualify:
 * a customer with neither licence buys exactly like one with a 2W licence from this state, so that is NOT listed here.
 */
const NO_CHARGE_CALLBACK_REASONS = ["2w_other_state", "own_ll"];

/**
 * True for leads where we take NO money, so they carry no price at all: a callback for a 2W licence from another state, and a
 * visitor outside our service area. Whatever course they looked at earlier is not a sale. A callback that
 * can still lead to a purchase (no preferred slot) keeps its quote, and a paid customer always keeps theirs.
 */
export function isNoChargeLead(draft: Draft, reason: EndReason): boolean {
  if (draft.payment.status !== "none") return false;
  if (reason === "outside_area") return true;
  const reasons = draft.callback?.reasons ?? [];
  return reason === "callback_requested" && reasons.length > 0 && reasons.every((r) => NO_CHARGE_CALLBACK_REASONS.includes(r));
}

export function quietReason(draft: Draft): EndReason {
  if (draft.journey.outOfZone || draft.signals?.waitlist) return "outside_area";
  if (draft.signals.dpNotPaid) return "dp_not_paid";
  if (draft.signals?.slotsTaken) return "slots_taken";
  if (draft.journey.lastStep === "booking_review") return "left_at_payment";
  if (draft.journey.segment === "unknown" && draft.payment.status === "none" && !draft.selections.course) return "left_early";
  return "abandoned";
}

const STEP_LABELS: Record<string, string> = {
  booking_plan: "Page 1 (about you)", booking_schedule: "Page 2 (course and times)", booking_review: "Page 3 (review and pay)",
  booking_down_payment: "Reservation payment page", booking_not_in_zone: "Outside-our-area page", booking_error: "Times-taken page",
  booking_success: "Thank-you page", booking_callback_thanks: "Call-back thank-you page",
};
/** The events that say what the customer DID (answers, choices, payment steps), as opposed to a page being opened. */
const ACTION_EVENTS = new Set(["dl_status_selected", "location_entered", "course_selected", "service_selected", "start_date_selected", "time_preference_changed", "slot_selected", "payment_option_selected", "expert_contact_requested", "availability_problem", "priority_hold_offer_viewed", "payment_initiated", "payment_failed"]);
const detailText = (d: Record<string, unknown>) => Object.entries(d).filter(([k, v]) => v != null && v !== "" && !["schema_version", "surface", "page_type", "page_key"].includes(k)).map(([k, v]) => k + "=" + (typeof v === "string" ? v : JSON.stringify(v))).join(", ");

/** "Funnel Drop-off Stage": the last page, when, and the last thing the customer did, in words Sales can read. */
export function describeDropOff(lastStep: string | null, lastActivityAt: string, events: Array<{ action: string; details: Record<string, unknown> }>): string {
  const last = [...events].reverse().find((e) => ACTION_EVENTS.has(e.action));
  const when = Number.isFinite(Date.parse(lastActivityAt)) ? new Date(Date.parse(lastActivityAt) + 330 * 60_000).toISOString().slice(0, 16).replace("T", " ") + " IST" : lastActivityAt;
  return [
    `Left at: ${lastStep ? (STEP_LABELS[lastStep] ? STEP_LABELS[lastStep] + " [" + lastStep + "]" : lastStep) : "Funnel entry (before any page)"}`,
    `Last activity: ${when}`,
    last ? `Last action: ${last.action.replaceAll("_", " ")}${detailText(last.details) ? " (" + detailText(last.details) + ")" : ""}` : "",
  ].filter(Boolean).join(" | ");
}

export function decide(src: DraftSources, draft: Draft, settings: Pick<SyncSettings, "waitMinutes">, now: Date): Decision {
  // Not a funnel visitor (another form on the website): never a lead from here.
  if (!draft.funnel) return { state: "excluded", endReason: null };
  if (draft.payment.status === "paid") return { state: "ready", endReason: "booking_paid" };
  if (draft.payment.status === "dp_paid") return { state: "ready", endReason: "dp_paid" };
  // A submitted callback is terminal; late slot telemetry is not a new outcome.
  if (src.callbacks.length) return { state: "ready", endReason: "callback_requested" };
  const actions: { at: string; reason: EndReason }[] = [];
  for (const event of src.events) {
    let reason: EndReason | undefined;
    if (event.event_name === "waitlist_joined") reason = "outside_area";
    if (event.event_name === "availability_problem" && draft.signals.availabilityProblem) reason = "no_slot";
    if (event.event_name === "expert_contact_requested" && event.properties?.cta_location !== "sales_callback_confirmed") reason = "expert_requested";
    if (event.event_name === "payment_failed") reason = "payment_failed";
    if (event.event_name === "page_viewed" && event.properties?.page_key === "booking_success") reason = "thank_you";
    if (reason) actions.push({ at: event.occurred_at, reason });
  }
  const latest = actions.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  const resumed = lastOf(src.events, (event) => ["dl_status_selected", "course_selected", "rto_services_changed", "slot_selected", "payment_option_selected"].includes(event.event_name));
  if (latest && (!resumed || latest.at >= resumed.occurred_at)) return { state: "ready", endReason: latest.reason };
  const last = Date.parse(draft.lead.lastActivityAt);
  if (Number.isFinite(last) && now.getTime() - last >= settings.waitMinutes * 60_000) return { state: "ready", endReason: quietReason(draft) };
  return { state: "draft", endReason: null };
}

// ───────────────────────── the record the sender will send ─────────────────────────

const REASON_TEXT: Record<EndReason, string> = {
  booking_paid: "Paid in full",
  dp_paid: "Down payment paid",
  callback_requested: "Asked for a call back",
  no_slot: "No slot could be offered",
  expert_requested: "Asked to talk to an expert",
  payment_failed: "Payment failed or was cancelled",
  thank_you: "Reached the thank-you page",
  abandoned: "Left the website without paying",
  left_early: "Left before saying whether they hold a 4W licence",
  left_at_payment: "Reached the payment page and left without paying",
  slots_taken: "Chosen slots were taken and they did not come back",
  dp_not_paid: "Was offered the down payment and did not pay it",
  outside_area: "Is outside our service area",
};
const LICENCE_TEXT = { dl: "has a 4W driving licence", ll: "has a 4W learner's licence", none: "has no 4W licence" } as const;
const SERVICE_TEXT = { LL_DL: "4W LL+DL", LL: "4W LL only", OWN_LL: "bringing their own LL" } as const;

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-15" -> "Tue, 15 Dec 2026" (anything else is returned as it came). */
export function niceDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${WEEKDAY_SHORT[d.getUTCDay()]}, ${Number(m[3])} ${MONTH_SHORT[Number(m[2]) - 1]} ${m[1]}`;
}
/** "09:00:00" -> "9:00 AM". */
export function niceTime(t: string): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  if (!m) return t;
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}

/** The readable note for Sales: only what is actually in the draft. */
export function buildNote(draft: Draft, reason: EndReason): string {
  // a first-50% booking is not "paid in full": the headline says what actually happened
  const headline = reason === "booking_paid" && draft.payment.mode === "first_half" ? "Paid the first 50%" : REASON_TEXT[reason];
  const lines = [`Website funnel: ${headline}.`];
  if (draft.signals?.waitlist) lines.unshift(`Waitlist · ${draft.signals.waitlist}.`);
  const j = draft.journey;
  if (draft.customer?.existing) lines.push("Existing Lane customer (this number already has a Lane account).");
  if ((draft.customer?.otherNumbers ?? []).length) lines.push(`Same email as other number(s): ${(draft.customer?.otherNumbers ?? []).join(", ")}.`);
  if (j.licence4W) lines.push(`Customer ${LICENCE_TEXT[j.licence4W]}.`);
  if (j.twoWheeler.has !== null) lines.push(`2W licence: ${j.twoWheeler.has ? "yes" : "no"}${j.twoWheeler.sameState === false ? " (another state)" : ""}.`);
  if (j.location) lines.push(`Location: ${j.location}.`);
  const c = draft.selections.course;
  if (c?.name) lines.push(`Course: ${c.name}${c.price != null && !isNoChargeLead(draft, reason) ? ` (Rs ${Math.round(c.price)})` : ""}.`);
  if (draft.selections.licenceService) lines.push(`Licence service: ${SERVICE_TEXT[draft.selections.licenceService]}.`);
  if (draft.selections.startDate) lines.push(`Preferred start: ${niceDate(draft.selections.startDate)}.`);
  const pf = draft.selections.preferences;
  if (pf) lines.push(pf.flexible ? "Flexible on days and times." : `Free on ${pf.days.join(", ") || "any day"}; ${pf.times.join(", ") || "any time"}.`);
  const sc = draft.selections.schedule;
  if (sc?.instructor) lines.push(`Instructor: ${sc.instructor}.`);
  if (sc) lines.push(`Proposed schedule: ${sc.lessonCount} classes${sc.first ? ` from ${niceDate(sc.first.date)} ${niceTime(sc.first.startTime)}` : ""} (${sc.state === "booked" ? "approved by Ops" : "waiting for Ops approval"}).`);
  if (draft.payment.status === "dp_paid" && draft.payment.amount != null) lines.push(`Down payment: Rs ${Math.round(draft.payment.amount)}.`);
  if (draft.payment.status === "paid" && draft.payment.amount != null) {
    lines.push(draft.payment.mode === "first_half" ? `Paid Rs ${Math.round(draft.payment.amount)} now (first half)${draft.payment.dueLater ? `, Rs ${Math.round(draft.payment.dueLater)} due after the first class` : ""}.` : `Paid Rs ${Math.round(draft.payment.amount)} in full.`);
  }
  if (draft.ops) lines.push(`Ops: ${draft.ops.decision}${draft.ops.reason ? ` (${draft.ops.reason})` : ""}.`);
  if (draft.signals?.availabilityProblem === "none") lines.push("No slot for the chosen days and times.");
  if (draft.signals?.availabilityProblem === "slots_no_date") lines.push("Slots exist, but not from the chosen start date.");
  if (draft.callback.reasons.includes("2w_other_state")) lines.push("Asked for a call back (2W licence from another state).");
  if (draft.callback.reasons.includes("own_ll")) lines.push("Asked for a call back: will arrange their own learner's licence (LL); call to plan the lessons.");
  if (draft.callback.reasons.includes("no_preferred_slot")) lines.push("Asked for a call back: not getting the preferred slot.");
  if (draft.callback.requested && !draft.callback.reasons.some((r) => r === "2w_other_state" || r === "no_preferred_slot" || r === "own_ll")) lines.push("Asked for a call back.");
  if (draft.callback.preferredTime) lines.push(`Preferred time to call: ${callbackTimeLabel(draft.callback.preferredTime) ?? draft.callback.preferredTime}.`);
  if (draft.signals?.slotsTaken && reason === "slots_taken") lines.push("The slots they picked were taken while they were booking.");
  if (draft.journey.licence4W === "dl") lines.push("This customer already has a 4W driving licence: we can offer him our 2W RTO services (two-wheeler licence work).");
  if (draft.payment.status === "none" && !draft.callback.requested && draft.tracking?.dropOff) {
    const how: Partial<Record<EndReason, string>> = { payment_failed: "payment failed", left_at_payment: "left at the payment page", no_slot: "no slot for the chosen days and times", slots_taken: "the chosen slots were taken", dp_not_paid: "was offered the down payment and did not pay", outside_area: "outside our service area", expert_requested: "asked to talk to an expert", left_early: "left right after sign-up", abandoned: "left before finishing" };
    lines.push(`Did not complete (Lead Stage stays NEW): ${how[reason] ?? "left"}. ${draft.tracking.dropOff}.`);
  }
  if (REASON_RANK[reason] === 1 && j.lastStep) lines.push(`Last step: ${j.lastStep}.`);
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
  set("Customer Location", draft.journey.location);
  set("Instructor Name", draft.selections.schedule?.instructor);
  if (draft.journey.coords?.lat != null && draft.journey.coords.lng != null) {
    set("Latitude", String(draft.journey.coords.lat));
    set("Longitude", String(draft.journey.coords.lng));
  }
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
