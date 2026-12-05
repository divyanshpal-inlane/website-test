// "Do you have a 4W licence?" -> LL for 4W / Yes, I have DL for 4W.
//
// ONE implementation for both licences: `licenceType` only changes the sales-call note and the licence tag.
// ("No license" is a different, not yet built flow and is deliberately NOT handled here.)
//
// The decision (spec "Step 2", evaluated in this order):
//   a. Is the learner's location inside an instructor polygon?  No  -> Outcome B (token), reason NOT_IN_POLYGON
//   b. Run class scheduling. Slots available?                   No  -> Outcome B (token), reason NO_SLOTS_AVAILABLE
//                                                               Yes -> Outcome A (full payment)
//
//   Outcome A  slots HELD -> FULL payment -> confirm the held slots -> two independent chains:
//                 1. schedule management -> Ops organises the classes
//                 2. Cratio lead (Web Funnel | Closed Won | "add services") + a sales-call task for RTO services
//   Outcome B  tell the learner classes cannot be scheduled right now -> TOKEN payment (Rs 1000, configurable) ->
//              NO scheduling, NO Ops -> Cratio lead (DP Paid, Classes, "add services") + the same sales-call task.
//              The booking stays PENDING_SCHEDULING (what happens next is not part of this flow).
//
// Pure: no Deno or database imports.

export type LicenceType = "LL" | "DL";
export const LICENCE_TYPES: LicenceType[] = ["LL", "DL"];

/** What the (black-box) class scheduling module answers. */
export type SchedulingResult = "NOT_IN_POLYGON" | "NO_SLOTS_AVAILABLE" | "SCHEDULED";
export type OutcomeBReason = "NOT_IN_POLYGON" | "NO_SLOTS_AVAILABLE";

export type BookingFlowStatus = "SCHEDULED" | "PENDING_SCHEDULING";
export type LeadStage = "CLOSED_WON" | "DP_PAID";

export interface LicenceFlowOutcome {
  licenceType: LicenceType;
  outcome: "A" | "B";
  paymentKind: "FULL" | "TOKEN";
  /** Schedule management + Ops are triggered only here. */
  scheduleAndOps: boolean;
  leadStage: LeadStage;
  /** Why Outcome B happened (recorded on the booking); null for Outcome A. */
  reason: OutcomeBReason | null;
  /** The sales-call task note: the ONLY text that differs between LL and DL. */
  salesNote: string;
  bookingStatus: BookingFlowStatus;
}

export function isLicenceType(v: unknown): v is LicenceType {
  return v === "LL" || v === "DL";
}

export const DEFAULT_SALES_NOTES: Record<LicenceType, string> = {
  LL: "User have 4W LL, offer them 4W DL from LL, 2W RTO and migration services",
  DL: "User have 4W DL, offer them 2W RTO and migration services",
};

/** The sales-call note for a customer who brings their own learner's licence (configurable: app_settings.licence_flow.own_ll_note). */
export const DEFAULT_OWN_LL_NOTE = "Customer will bring their own Learner's Licence. Paid in full, classes not scheduled yet. Call to confirm when the LL will be ready and schedule the classes.";

export interface LicenceFlowSettings {
  ownLlNote: string;
  salesNotes: Record<LicenceType, string>;
  /** What the learner is told when classes cannot be scheduled right now (the spec leaves the copy open). */
  messages: Record<OutcomeBReason, string>;
}

export const DEFAULT_MESSAGES: Record<OutcomeBReason, string> = {
  NOT_IN_POLYGON:
    "We currently don't have an active instructor available in your area. You can proceed by paying a ₹{amount} down payment.",
  NO_SLOTS_AVAILABLE:
    "We currently cannot assign an instructor for your complete course schedule. You can proceed by paying a ₹{amount} down payment.",
};

const clean = (v: unknown, max = 600): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t && t.length <= max ? t : null;
};

/** `app_settings.licence_flow`: { sales_notes: {LL, DL}, messages: {not_in_polygon, no_slots}, cratio: {...} }. */
export function readLicenceFlowSettings(raw: unknown): LicenceFlowSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const notes = (v.sales_notes && typeof v.sales_notes === "object" ? v.sales_notes : {}) as Record<string, unknown>;
  const msgs = (v.messages && typeof v.messages === "object" ? v.messages : {}) as Record<string, unknown>;
  return {
    salesNotes: { LL: clean(notes.LL) ?? DEFAULT_SALES_NOTES.LL, DL: clean(notes.DL) ?? DEFAULT_SALES_NOTES.DL },
    ownLlNote: clean(v.own_ll_note) ?? DEFAULT_OWN_LL_NOTE,
    messages: {
      NOT_IN_POLYGON: clean(msgs.not_in_polygon) ?? DEFAULT_MESSAGES.NOT_IN_POLYGON,
      NO_SLOTS_AVAILABLE: clean(msgs.no_slots) ?? DEFAULT_MESSAGES.NO_SLOTS_AVAILABLE,
    },
  };
}

export function salesNoteFor(licenceType: LicenceType, settings: LicenceFlowSettings = readLicenceFlowSettings(null)): string {
  return settings.salesNotes[licenceType];
}

/** The learner-facing sentence, with the token amount filled in. */
export function outcomeBMessage(reason: OutcomeBReason, amountRupees: number, settings: LicenceFlowSettings = readLicenceFlowSettings(null)): string {
  const money = Math.round(amountRupees).toLocaleString("en-IN");
  return settings.messages[reason].replaceAll("{amount}", money);
}

/**
 * The whole decision. `inPolygon` is evaluated first and `scheduling` is only consulted when the learner is inside a
 * polygon (a learner outside never reaches class scheduling).
 */
export function decideOutcome(args: {
  licenceType: LicenceType;
  inPolygon: boolean;
  scheduling?: SchedulingResult | null;
  settings?: LicenceFlowSettings;
}): LicenceFlowOutcome {
  const { licenceType } = args;
  if (!isLicenceType(licenceType)) throw new Error(`unsupported licence type: ${String(licenceType)}`);
  const salesNote = salesNoteFor(licenceType, args.settings);
  const b = (reason: OutcomeBReason): LicenceFlowOutcome => ({
    licenceType,
    outcome: "B",
    paymentKind: "TOKEN",
    scheduleAndOps: false,
    leadStage: "DP_PAID",
    reason,
    salesNote,
    bookingStatus: "PENDING_SCHEDULING",
  });
  if (!args.inPolygon) return b("NOT_IN_POLYGON");
  if (args.scheduling === "SCHEDULED") {
    return { licenceType, outcome: "A", paymentKind: "FULL", scheduleAndOps: true, leadStage: "CLOSED_WON", reason: null, salesNote, bookingStatus: "SCHEDULED" };
  }
  // NO_SLOTS_AVAILABLE, and anything that is not a successful hold, is treated as "no slots".
  return b(args.scheduling === "NOT_IN_POLYGON" ? "NOT_IN_POLYGON" : "NO_SLOTS_AVAILABLE");
}

/** Maps the scheduler's failure codes to the black-box answer; null = not a shortage (retry, already assigned ...). */
export function schedulingResultFromFailure(reason: string | null | undefined): SchedulingResult | null {
  switch (reason) {
    case "INSUFFICIENT_SLOTS":
    case "NO_AVAILABILITY":
      return "NO_SLOTS_AVAILABLE";
    case "NO_INSTRUCTOR":
      return "NOT_IN_POLYGON";
    default:
      return null;
  }
}

/** The DP shortage reasons already used by the token path, expressed in the spec's terms. */
export function outcomeReasonFromShortage(shortageReason: string): OutcomeBReason {
  return shortageReason === "NO_ACTIVE_INSTRUCTOR" ? "NOT_IN_POLYGON" : "NO_SLOTS_AVAILABLE";
}

/** LL or DL from the funnel's qualification (classes journeys only), else null. */
export function licenceTypeFromQualification(q: { service?: string; licences?: Record<string, { status?: string } | undefined> } | null | undefined): LicenceType | null {
  if (!q || q.service === "RTO_ONLY") return null;
  const s = q.licences?.["4W"]?.status;
  return s === "ll" ? "LL" : s === "dl" ? "DL" : null;
}
