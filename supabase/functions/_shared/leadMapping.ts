// JSON -> Cratio lead: the ONE place that says which piece of the customer's JSON draft goes into which Cratio field.
//
// The draft (leadDraft.ts) is the single record of everything the funnel captured about a customer. This file turns it into the
// flat webhook payload, with a readable rule per Cratio field:
//
//     { key: "courseFee", value: "{selections.course.price|round}" }      Cratio field  <-  place in the JSON
//
// `{path}` is a place in the draft (dots go deeper); `{ctx.xxx}` is a ready-made value derived from the draft (the readable note,
// the Sales follow-up line, "Paid in full" ...). A rule whose value comes out empty is simply not sent.
//
// Changing how the lead LOOKS = changing a rule. No code is needed: app_settings.cratio_lead_sync.send.mapping holds overrides
// ("cratioKey": "template", or null to stop sending a field) that are merged over DEFAULT_RULES.
//
// COVERAGE lists EVERY place in the JSON and where it ends up (a Cratio field, the note, or nowhere with the reason), and a test
// fails if the JSON grows a place that is not listed, so nothing the funnel captures is dropped by accident.
//
// Pure: no network, no database, no Deno.

import { DEFAULT_CRATIO_KEYS } from "./dpFlow.ts";
import { DEFAULT_CRATIO_MAPPING } from "./cratioMapping.ts";
import { CUSTOMER_FUNNEL_CAMPAIGN, CUSTOMER_FUNNEL_SOURCE, dpCratioAttribution, funnelDropOff, funnelPath, funnelStage } from "./cratioFunnelRest.ts";
import { cratioCourseOption } from "./cratioCourseOption.ts";
import { buildNote, isNoChargeLead, niceDate, niceTime, REASON_RANK, type Draft, type EndReason, type Segment } from "./leadDraft.ts";

const K = DEFAULT_CRATIO_KEYS;

export interface Rule {
  /** The Cratio webhook field. */
  key: string;
  /** A template: text with {path|filter} placeholders. */
  value: string;
}

/** The lead today: the fields of the funnel's existing webhook integration, filled from the draft. */
export const DEFAULT_RULES: Rule[] = [
  // who
  { key: K.name, value: "{ctx.displayName}" },
  { key: K.email, value: "{email}" },
  // "+91" + the 10 digits: the CRM stores and matches numbers in this form (91 without the plus made a second, different number)
  { key: K.phone, value: "{ctx.phone91}" },
  // where it sits in the CRM (the stage name is decided later: it comes from the settings, per end reason)
  { key: K.leadStage, value: "{ctx.stage}" },
  { key: K.leadSource, value: "{ctx.source}" },
  // the two funnel-tracking fields (Cratio: "Customer Path" and "Drop Off Stage")
  { key: "customerPath", value: "{ctx.customerPath}" },
  { key: "dropOffStage", value: "{ctx.dropOffStage}" },
  { key: "expectedRevenue", value: "{ctx.expectedRevenue}" },
  { key: K.source, value: "{ctx.source}" },
  { key: K.leadDate, value: "{ctx.nowIso}" },
  // Call Date: the day Sales should call = the day the lead is created / updated (the preferred time of day is in the notes)
  { key: "callDate", value: "{ctx.nowIso}" },
  // what the lead is for (the CRM webhook only creates a lead when ad name, service interest and locality are present)
  { key: K.adName, value: "{ctx.adName}" },
  { key: K.serviceInterest, value: "{ctx.serviceInterest}" },
  { key: K.serviceType, value: "{ctx.serviceType}" },
  { key: "addServices", value: "{ctx.addServices}" },
  // where the customer is
  { key: K.locality, value: "{ctx.place}" },
  { key: K.customerLocation, value: "{journey.location}" },
  // the licence and the course they chose
  { key: K.fourWheelerDl, value: "{ctx.fourWheelerDl}" },
  { key: K.courseApplicable, value: "{ctx.courseOption}" },
  { key: K.courseTenure, value: "{ctx.courseTenure}" },
  // Price fields are ONE number everywhere: course + licence/RTO combined (the notes keep the itemised breakdown).
  { key: K.courseFee, value: "{ctx.expectedRevenue}" },
  { key: K.priceOffered, value: "{ctx.expectedRevenue}" },
  // money
  { key: K.paymentAmount, value: "{payment.amount|round}" },
  // 50% payments: the price fields hold the full total, so the balance goes here (Cratio "Amount Due")
  { key: "amountDue", value: "{ctx.amountDue}" },
  { key: K.paymentStatus, value: "{ctx.paymentStatusText}" },
  { key: K.paymentId, value: "{payment.bookingId}" },
  // the story for Sales
  { key: K.additionalNotes, value: "{ctx.note}" },
  { key: K.nextFollowUpNotes, value: "{ctx.followUp}" },
  // where they came from
  // Campaign Name is a REQUIRED Cratio field: the real campaign, else the funnel
  { key: K.campaignName, value: `{attribution.campaign|or:${CUSTOMER_FUNNEL_CAMPAIGN}}` },
  { key: K.campaignContent, value: "{attribution.content}" },
  { key: K.medium, value: "{attribution.medium}" },
  { key: K.clickId, value: "{attribution.gclid}" },
  // Source: the real campaign source when there is one, else the funnel itself
  { key: "utm_source", value: `{attribution.source|or:${CUSTOMER_FUNNEL_SOURCE}}` },
  // the shared webhook already maps 4 Wheeler DL to the key "license" (used by the website pop-up): send it too, so that mapping works unchanged
  { key: "license", value: "{ctx.fourWheelerDl}" },
  // Instructor Name: the instructor of the first proposed / approved class (empty until a schedule exists)
  { key: "instructorName", value: "{ctx.instructorName}" },
  { key: "twoWheelerDl", value: "{ctx.twoWheelerDl}" },
  { key: "stateOfDlIssued", value: "{ctx.stateOfDlIssued}" },
  { key: "latitude", value: "{ctx.latitude}" },
  { key: "longitude", value: "{ctx.longitude}" },
  { key: "utm_medium", value: "{attribution.medium}" },
  // the Cratio webhook maps Campaign Content from utm_content (not campaignContent)
  { key: "utm_content", value: "{attribution.content}" },
  { key: "utm_campaign", value: `{attribution.campaign|or:${CUSTOMER_FUNNEL_CAMPAIGN}}` },
];

/** Every place in the draft JSON and where it goes. "internal" = never sent, and why. */
export const COVERAGE: Array<{ path: string; to: string }> = [
  { path: "tracking.dropOff", to: "dropOffStage (webhook) / Drop Off Stage (REST API): where the customer stopped; 'Not dropped off: <stage>' once they paid or asked for a call back" },
  { path: "tracking.events", to: "customerPath (webhook) / Customer Path (REST API): every step in order with time and selected values" },
  { path: "v", to: "internal: the draft's version number" },
  { path: "phone10", to: `${K.phone} (with 91 in front)` },
  { path: "name", to: K.name },
  { path: "email", to: K.email },
  { path: "funnel", to: "internal: marks a visitor of the booking funnel (only they get a lead)" },
  { path: "lead.id", to: "internal: our own lead id" },
  { path: "lead.firstSeenAt", to: "internal: the lead's date is the moment it is created (leadDate)" },
  { path: "lead.lastActivityAt", to: "internal: used to decide when the visitor went quiet" },
  { path: "attribution.source", to: "utm_source" },
  { path: "attribution.medium", to: `utm_medium, ${K.medium}` },
  { path: "attribution.campaign", to: `utm_campaign, ${K.campaignName}` },
  { path: "attribution.content", to: `utm_content, ${K.campaignContent}` },
  { path: "attribution.term", to: "internal: no Cratio field for the search term" },
  { path: "attribution.gclid", to: K.clickId },
  { path: "journey.lastStep", to: "note (\"Last step\", for a visitor who left)" },
  { path: "journey.steps", to: "internal: the page trail (only the last step goes in the note)" },
  { path: "journey.location", to: `${K.locality}, ${K.customerLocation}, note` },
  { path: "journey.coords.lat", to: "latitude (Cratio Latitude)" },
  { path: "journey.coords.lng", to: "longitude (Cratio Longitude)" },
  { path: "journey.serviceable", to: "internal: every funnel lead is in an area we serve or open" },
  { path: "journey.outOfZone", to: "internal: outside-area visitors are a later case" },
  { path: "journey.licence4W", to: `${K.fourWheelerDl}, ${K.adName}, note, ${K.nextFollowUpNotes}` },
  { path: "journey.twoWheeler.has", to: "note (only when the customer was asked)" },
  { path: "journey.twoWheeler.sameState", to: "note (only when the customer was asked)" },
  { path: "journey.segment", to: "internal: the kind of customer; decides the follow-up line, the test stage name and the ad name" },
  { path: "customer.existing", to: "note (\"Existing Lane customer\"); the stage gets an \"existing\" kind" },
  { path: "customer.otherNumbers", to: "note (\"Same email as other number(s)\")" },
  { path: "signals.waitlist", to: "note (\"Waitlist · <city>\", first line) and the follow-up line; ends the journey as outside_area at once" },
  { path: "signals.slotsTaken", to: "decides the case (the chosen slots were taken)" },
  { path: "signals.dpNotPaid", to: "decides the case (down payment offered, not paid)" },
  { path: "journey.path", to: "internal: which branch of the funnel (decides the case, not a field)" },
  { path: "selections.course.id", to: "internal: our course id" },
  { path: "selections.course.name", to: `${K.courseApplicable}, note` },
  { path: "selections.course.price", to: "note (itemised) and the combined price when no total is known" },
  { path: "selections.quotedTotal", to: `${K.courseFee}, ${K.expectedRevenue}, ${K.priceOffered}: ONE combined course + licence/RTO number` },
  { path: "selections.course.lessons", to: K.courseTenure },
  { path: "selections.licenceService", to: "note (the licence service of a customer with no 4W licence)" },
  { path: "selections.schedule.instructor", to: "instructorName (Cratio Instructor Name), note" },
  { path: "selections.startDate", to: "note (\"Preferred start\")" },
  { path: "selections.preferences.startDate", to: "note (as the preferred start)" },
  { path: "selections.preferences.flexible", to: "note (\"Flexible on days and times\")" },
  { path: "selections.preferences.days", to: "note (\"Free on ...\")" },
  { path: "selections.preferences.times", to: "note (\"Free on ...\")" },
  { path: "selections.schedule.lessonCount", to: "note (\"Proposed schedule\")" },
  { path: "selections.schedule.first.date", to: "note (\"Proposed schedule\")" },
  { path: "selections.schedule.first.startTime", to: "note (\"Proposed schedule\")" },
  { path: "selections.schedule.state", to: "note (waiting for Ops / approved by Ops)" },
  { path: "payment.status", to: `${K.paymentStatus}, note` },
  { path: "payment.bookingId", to: K.paymentId },
  { path: "payment.amount", to: `${K.paymentAmount}, note` },
  { path: "payment.mode", to: `${K.paymentStatus}, note (full / first half)` },
  { path: "payment.total", to: "note (through the amount due after the first class)" },
  { path: "payment.dueLater", to: "amountDue (Cratio Amount Due, 50% payments only), note (\"due after the first class\")" },
  { path: "ops.decision", to: "note (\"Ops: approved / rejected\")" },
  { path: "ops.reason", to: "note (Ops' reason for a rejection)" },
  { path: "ops.decidedAt", to: "internal: when Ops decided" },
  { path: "signals.availabilityProblem", to: "note (no slot / not from the start date); also decides the case" },
  { path: "signals.expertRequested", to: "decides the case (asked to talk to an expert)" },
  { path: "signals.paymentFailed", to: `decides the case; ${K.paymentStatus} = Failed` },
  { path: "callback.requested", to: "decides the case (asked for a call back)" },
  { path: "callback.reasons", to: "note (why they asked for a call)" },
  { path: "callback.preferredTime", to: "note (\"Preferred time to call\")" },
];

// ───────────────────────── the template engine ─────────────────────────

const TOKEN = /\{([A-Za-z0-9_.]+)((?:\|[A-Za-z0-9_:. -]+)*)\}/g;

function get(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const FILTERS: Record<string, (v: unknown, arg?: string) => unknown> = {
  round: (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? "" : String(Math.round(Number(v)))),
  upper: (v) => String(v ?? "").toUpperCase(),
  date: (v) => (typeof v === "string" ? niceDate(v) : ""),
  time: (v) => (typeof v === "string" ? niceTime(v) : ""),
  join: (v) => (Array.isArray(v) ? v.join(", ") : String(v ?? "")),
  yes: (v) => (v === true ? "Yes" : v === false ? "No" : ""),
  or: (v, arg) => (v == null || String(v).trim() === "" ? (arg ?? "") : v),
};

export function renderTemplate(template: string, root: unknown): string {
  return template.replace(TOKEN, (_m, path: string, rest: string) => {
    let v: unknown = get(root, path);
    for (const f of rest.split("|").filter(Boolean)) {
      const [name, ...argParts] = f.split(":");
      const fn = FILTERS[name];
      if (fn) v = fn(v, argParts.join(":"));
    }
    if (v == null || typeof v === "object") return Array.isArray(v) ? v.join(", ") : "";
    return String(v);
  });
}

// ───────────────────────── the values derived from the draft ─────────────────────────

export interface LeadContext {
  displayName: string;
  phone91: string;
  stage: string;
  source: string;
  nowIso: string;
  adName: string;
  serviceInterest: string;
  serviceType: string;
  addServices: string;
  customerPath: string;
  dropOffStage: string;
  expectedRevenue: string;
  /** the balance still owed after a first-50% payment (empty otherwise) */
  amountDue: string;
  /** the course as Cratio's "Course Applicable" dropdown spells it (empty when it has no such option) */
  courseOption: string;
  instructorName: string;
  fourWheelerDl: "yes" | "no" | "";
  twoWheelerDl: "yes" | "no" | "";
  stateOfDlIssued: string;
  latitude: string;
  longitude: string;
  place: string;
  courseTenure: string;
  paymentStatusText: string;
  note: string;
  followUp: string;
}

const SEGMENT_WORDS: Record<Segment, string> = {
  dl: "a 4W driving licence (DL) holder",
  ll: "a 4W learner's licence (LL) holder",
  none: "someone with no 4W licence yet",
  unknown: "someone who did not say whether they hold a 4W licence",
  outside: "outside our service area",
};

/**
 * The Cratio stage for a lead. Order: the settings' stage for this kind of customer + reason ("dl.abandoned"), the settings' stage
 * for the reason, the single `send.stage`, and last a TEST stage name per kind of case, so every kind of lead is told apart while
 * the real stage names are not decided yet.
 */
const STAGE_BASE: Record<EndReason, string> = {
  booking_paid: "paid", thank_you: "finished", dp_paid: "dp-paid", callback_requested: "callback", no_slot: "no-slot", expert_requested: "expert",
  payment_failed: "payment-failed", abandoned: "left", left_early: "left-early", left_at_payment: "left-at-payment", slots_taken: "slots-taken",
  dp_not_paid: "dp-not-paid", outside_area: "outside-area",
};
export function testStageName(segment: Segment, existing: boolean, reason: EndReason): string {
  const base = STAGE_BASE[reason];
  if (existing) return `test-existing-${base}`;
  return segment === "unknown" || segment === "outside" ? `test-${base}` : `test-${segment}-${base}`;
}
/**
 * The FINAL stage rule (one place, used by every flow: 4W DL, 4W LL, no licence): a confirmed full payment is "Closed Won", a paid
 * down payment is "DP Paid - Classes" (or "DP Paid - LL/DL" for a customer with no 4W licence), a call back is "Callback". Every other
 * outcome has NO stage (Cratio's default applies; the drop-off field says where the customer stopped). The settings can still override a
 * stage per reason / kind ("stages"), and `send.stage` forces one stage for a test.
 */
export function stageFor(stages: Record<string, string>, single: string | null, draft: Draft, reason: EndReason): string {
  const segment = draft.journey.segment ?? draft.journey.licence4W ?? "unknown";
  const existing = draft.customer?.existing === true;
  const seg = existing ? "existing" : segment;
  return stages[`${seg}.${reason}`] ?? stages[reason] ?? single ?? funnelStage(draft, reason) ?? "";
}

/** What Sales should do with this lead, by how the journey ended. */
export function followUpFor(draft: Draft, reason: EndReason): string {
  const seg = draft.journey.segment ?? (draft.journey.licence4W ?? "unknown");
  const who = draft.customer?.existing ? `an existing Lane customer, ${SEGMENT_WORDS[seg]}` : SEGMENT_WORDS[seg];
  const holder = seg === "dl" || seg === "ll";
  const tail = holder ? "offer our additional 2W RTO services (two-wheeler licence work)." : "offer the right Lane course or licence service.";
  const upsell = holder ? "Offer our additional 2W RTO services (two-wheeler licence work)." : "Offer the right Lane course or licence service.";
  switch (reason) {
    case "left_early":
      return `Left right after sign-up, before saying which licence they hold. Call to find out and help them book. Customer is ${who}.`;
    case "left_at_payment":
      return `Reached the payment page and left: a warm lead, call soon to help them finish, then ${tail} Customer is ${who}.`;
    case "slots_taken":
      return `The slots they chose were taken and they did not come back. Call with fresh times, then ${tail} Customer is ${who}.`;
    case "dp_not_paid":
      return `We had no instructor or schedule for them and offered the down payment; they did not pay. Call to explain and offer an alternative, then ${tail} Customer is ${who}.`;
    case "outside_area":
      if (draft.signals?.waitlist) return `On the waitlist for ${draft.signals.waitlist}: they asked to be told the day we start there. Message them on launch day; no call needed now. Customer is ${who}.`;
      return `Their place is outside the area we serve today. Call to check the location and when we can serve it. Customer is ${who}.`;
    case "thank_you":
      return `Finished and reached the thank-you page. ${upsell} Customer is ${who}.`;
    case "booking_paid": {
      const service = draft.selections.licenceService;
      const licence = service === "LL_DL" ? "learner’s and driving licence" : service === "LL" ? "learner’s licence only" : null;
      const classes = Boolean(draft.selections.course);
      if (!licence) {
        return `${draft.payment.mode === "first_half" ? "Paid the first installment" : "Paid"} for 4W classes. ${upsell} Customer is ${who}.`;
      }
      const total = draft.payment.total;
      const course = draft.selections.course?.price;
      const quote = total == null ? "" : ` Booking total: Rs ${Math.round(total)}${course == null ? "" : ` (course fee Rs ${Math.round(course)})`}.`;
      const paid = draft.payment.mode === "first_half" ? "First installment received" : "Payment received";
      return `${paid} for ${classes ? "4W classes + " : ""}${licence}.${quote} Help the learner complete their licence application.`;
    }
    case "dp_paid":
      return `Paid the down payment. ${upsell} Customer is ${who}.`;
    case "callback_requested":
      if (draft.callback.reasons.includes("own_ll")) return `Asked for a call back: will arrange their own learner's licence (LL). Call to confirm when the LL will be ready and plan the classes${draft.selections.course?.name ? ` for ${draft.selections.course.name}` : ""}. Customer is ${who}.`;
      return `Asked for a call back${draft.callback.preferredTime ? ` (${draft.callback.preferredTime})` : ""}. Help them book${draft.selections.course?.name ? ` ${draft.selections.course.name}` : " classes"}${draft.selections.startDate ? ` starting ${draft.selections.startDate}` : ""}. ${tail} Customer is ${who}.`;
    case "no_slot":
      return `We could not offer a schedule. Call with other times or dates, then ${tail} Customer is ${who}.`;
    case "expert_requested":
      return `Asked to talk to an expert. Call, then ${tail} Customer is ${who}.`;
    case "payment_failed":
      return `Payment did not go through. Call to help them pay, then ${tail} Customer is ${who}.`;
    default:
      return `Did not finish booking. Call to help them, then ${tail} Customer is ${who}.`;
  }
}

import { cratioServiceType } from "./cratioServiceType.ts";

export function leadContext(draft: Draft, reason: EndReason, stage: string, nowIso: string, previousReason?: string | null): LeadContext {
  const seg = draft.journey.segment ?? (draft.journey.licence4W ?? "unknown");
  const holder = seg === "dl" || seg === "ll";
  const lessons = draft.selections.course?.lessons;
  const paymentStatusText =
    draft.payment.status === "paid" ? (draft.payment.mode === "first_half" ? "Paid (first half)" : "Paid in full") : draft.payment.status === "dp_paid" ? "Down payment paid" : reason === "payment_failed" ? "Failed" : "Not paid";
  return {
    displayName: draft.name || `Website visitor ${draft.phone10.slice(-4)}`,
    phone91: `+91${draft.phone10}`,
    stage,
    source: DEFAULT_CRATIO_MAPPING.source,
    nowIso,
    adName: holder ? `Website Funnel - 2W RTO add-on (4W ${seg.toUpperCase()} holder)` : `Website Funnel - Lane driving (${seg === "none" ? "no 4W licence" : seg === "outside" ? "outside service area" : "licence not given"})`,
    serviceInterest: holder ? "2W RTO services (additional)" : "Driving classes and licence services",
    serviceType: cratioServiceType(draft.selections.licenceService, Boolean(draft.selections.course) || holder, seg === "none"),
    addServices: holder ? "Yes" : "",
    instructorName: draft.selections.schedule?.instructor ?? "",
    // a visitor outside our area chose nothing we can sell: no course fields
    courseOption: reason === "outside_area" ? "" : cratioCourseOption(draft.selections.course?.name, draft.journey.licence4W),
    // the CRM's own option values are lower case ("yes")
    fourWheelerDl: seg === "dl" ? "yes" : seg === "ll" || seg === "none" ? "no" : "",
    twoWheelerDl: draft.journey.twoWheeler?.has === true ? "yes" : draft.journey.twoWheeler?.has === false ? "no" : "",
    stateOfDlIssued: draft.journey.twoWheeler?.has === true && draft.journey.twoWheeler?.sameState === true ? "Karnataka" : "",
    latitude: draft.journey.coords?.lat != null ? String(draft.journey.coords.lat) : "",
    longitude: draft.journey.coords?.lng != null ? String(draft.journey.coords.lng) : "",
    place: draft.journey.location || "Not given",
    courseTenure: lessons != null && reason !== "outside_area" ? `${lessons} Hours` : "",
    paymentStatusText,
    customerPath: funnelPath(draft),
    dropOffStage: funnelDropOff(draft, reason),
    amountDue: draft.payment.mode === "first_half" && draft.payment.dueLater ? String(Math.round(draft.payment.dueLater)) : "",
    expectedRevenue: isNoChargeLead(draft, reason) ? "" : (draft.payment.total ?? draft.selections.quotedTotal ?? draft.selections.course?.price) != null ? String(Math.round(Number(draft.payment.total ?? draft.selections.quotedTotal ?? draft.selections.course?.price))) : "",
    note: (previousReason ? `UPDATE: this customer was sent earlier as "${previousReason}"; they have since moved on. ` : "") + buildNote(draft, reason),
    followUp: followUpFor(draft, reason),
  };
}

// ───────────────────────── the lead ─────────────────────────

const KEY_OK = /^[A-Za-z0-9 _.-]{1,60}$/;

/** The default rules with the overrides from the settings merged over them (a null removes a field; a new key adds one). */
export function effectiveRules(overrides: Record<string, string | null> | undefined | null): Rule[] {
  const rules = DEFAULT_RULES.map((r) => ({ ...r }));
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!KEY_OK.test(key)) continue;
    const i = rules.findIndex((r) => r.key === key);
    if (value === null) {
      if (i >= 0) rules.splice(i, 1);
    } else if (typeof value === "string" && value.length <= 500) {
      if (i >= 0) rules[i].value = value;
      else rules.push({ key, value });
    }
  }
  return rules;
}

/** The flat webhook payload from the draft. A field whose value comes out empty is left out. */
export function buildLeadFromRules(draft: Draft, reason: EndReason, opts: { stage: string; nowIso: string; overrides?: Record<string, string | null> | null; previousReason?: string | null }): Record<string, string> {
  const root = { ...draft, ctx: leadContext(draft, reason, opts.stage, opts.nowIso, opts.previousReason) };
  if (reason === "dp_paid") {
    root.attribution = { ...draft.attribution, ...dpCratioAttribution(draft.attribution.source, draft.attribution.campaign) };
  }
  const out: Record<string, string> = {};
  for (const rule of effectiveRules(opts.overrides)) {
    const value = renderTemplate(rule.value, root).trim();
    if (value !== "") out[rule.key] = value;
  }
  return out;
}

/** The mapping as a table (Cratio field <- rule), for review. */
/** Is `next` further along than `prev`? (decides whether a lead already sent is sent again as an UPDATE) */
export const isUpgrade = (prev: EndReason, next: EndReason): boolean => REASON_RANK[next] > REASON_RANK[prev];

export function mappingTable(overrides?: Record<string, string | null> | null): Array<{ key: string; rule: string }> {
  return effectiveRules(overrides).map((r) => ({ key: r.key, rule: r.value }));
}
