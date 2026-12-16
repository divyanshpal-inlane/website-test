import { buildNote, isNoChargeLead, type Draft, type EndReason } from "./leadDraft.ts";

export const hasFunnelRestCredentials = (env: (name: string) => string | undefined) => Boolean(env("CRATIO_REST_BASE_URL") && env("CRATIO_REST_API_KEY"));

export const CUSTOMER_FUNNEL_SOURCE = "Website - Customer Web Funnel";
export const CUSTOMER_FUNNEL_CAMPAIGN = "Customer Web Funnel";

// The website records "direct" for visits without a referrer. Replace that
// placeholder only on the way to Cratio, keeping real campaign data intact.
export function dpCratioAttribution(source?: string | null, campaign?: string | null) {
  const value = (raw: string | null | undefined, fallback: string) => {
    const text = raw?.trim();
    return !text || text.toLowerCase() === "direct" ? fallback : text;
  };
  return { source: value(source, CUSTOMER_FUNNEL_SOURCE), campaign: value(campaign, CUSTOMER_FUNNEL_CAMPAIGN) };
}

// The stage names are Cratio's own options, spelled exactly as they are configured there (including "servisable").
export const STAGE = {
  CLOSED_WON: "CLOSED WON",
  DP_CLASSES: "DP Paid - Classes",
  DP_LL_DL: "DP Paid - LL/DL",
  HALF_PAID: "50% PAYMENT DONE", // any course booking paid in two installments, once the first 50% is paid
  CALL_BACK: "CALL BACK",
  AGREED_TO_PAY: "Agreed to pay",
  HOT_LEAD: "Hot Lead- Close to conversion",
  SLOT_NOT_AVAILABLE: "Slot Not Available",
  INSTRUCTOR_NOT_AVAILABLE: "Instructor Not Available",
  AREA_NOT_SERVICEABLE: "Area not servisable",
  OUT_OF_BANGALORE: "OUT OF BANGALORE", // a visitor outside our service area: nothing can be bought
  RNR: "RNR", // a visitor who simply left: Sales calls them (no answer yet)
} as const;
const PAID_STAGES: string[] = [STAGE.CLOSED_WON, STAGE.DP_CLASSES, STAGE.DP_LL_DL];

export function funnelStage(draft: Draft, reason: EndReason): string | undefined {
  // payment first (a confirmed payment is the highest priority and locks the stage)
  if (reason === "booking_paid" && draft.payment.status === "paid" && draft.payment.mode === "full") return STAGE.CLOSED_WON;
  // the first 50% of a course booking (every licence case): not Closed Won until the balance is paid
  if (reason === "booking_paid" && draft.payment.status === "paid" && draft.payment.mode === "first_half") return STAGE.HALF_PAID;
  if (reason === "dp_paid" && draft.payment.status === "dp_paid") {
    return draft.journey.licence4W === "none" ? STAGE.DP_LL_DL : STAGE.DP_CLASSES;
  }
  // no payment: the latest outcome, from Cratio's own stage list. A visitor who simply left (abandoned, left early) has NO stage:
  // Cratio's default (NEW) applies and the drop-off field says where they stopped.
  if (reason === "callback_requested" && draft.callback.requested) return STAGE.CALL_BACK;
  if (reason === "outside_area") return STAGE.OUT_OF_BANGALORE;
  if (reason === "expert_requested") return STAGE.CALL_BACK; // asked to talk to someone: they want a call
  // Everything else (left on a page, payment failed, no slot, declined the down payment, outside our area) has NO stage: Cratio's default
  // (NEW) applies, and the note + Drop Off Stage say where and how the customer left. Only these stages are ever sent:
  // Closed Won, 50% PAYMENT DONE, DP Paid - Classes, DP Paid - LL/DL, CALL BACK, OUT OF BANGALORE.
}

/** "Customer Funnel Path": every recorded step in order, one line each (time | action | step | selected values). */
export function funnelPath(draft: Draft): string {
  return (draft.tracking?.events ?? []).map((entry) => {
    const details = Object.entries(entry.details).filter(([, value]) => value != null)
      .map(([key, value]) => key + "=" + (typeof value === "string" ? value : JSON.stringify(value))).join(", ");
    return [entry.at, entry.action.replaceAll("_", " "), entry.step, details].filter(Boolean).join(" | ");
  }).join("\n");
}

/**
 * "Funnel Drop-off Stage": where a customer without a qualifying outcome stopped. A customer who paid or asked for a call back is NOT a
 * drop-off: the text says what they completed instead (so a later update supersedes an earlier drop-off). Empty when nothing is known.
 */
export function funnelDropOff(draft: Draft, reason: EndReason): string {
  const stage = funnelStage(draft, reason);
  // a customer who paid or asked for a call back is NOT a drop-off (the other stages, like "Hot Lead", are still drop-offs)
  if (stage && (PAID_STAGES.includes(stage) || stage === STAGE.CALL_BACK)) return "Not dropped off: " + stage;
  if (draft.payment.status !== "none") return "Not dropped off: payment made";
  if (draft.callback.requested) return "Not dropped off: asked for a call back";
  return draft.tracking?.dropOff ?? "";
}

import { cratioServiceType } from "./cratioServiceType.ts";

export function funnelRestRecord(draft: Draft, reason: EndReason, fields: Record<string, string> = {}): Record<string, string | number | null> {
  const path = funnelPath(draft);
  const paymentEvent = draft.tracking?.events.find((event) => ["payment_success", "Deposit paid", "Booking payment completed"].includes(event.action) && (event.details.paymentId || event.details.payment_id));
  const lead: Record<string, string | number | null> = {
    "Contact Name": draft.name,
    "Mobile Number": "+91" + draft.phone10,
    "Lead Source": CUSTOMER_FUNNEL_SOURCE,
    "Customer Path": path,
    "Drop Off Stage": draft.tracking?.dropOff ?? null,
    "Additional Notes": buildNote(draft, reason),
  };
  const stage = funnelStage(draft, reason);
  if (stage) lead["Lead Stage"] = stage;
  const noCharge = isNoChargeLead(draft, reason);
  const dp = reason === "dp_paid" ? dpCratioAttribution(draft.attribution.source, draft.attribution.campaign) : null;
  const values: Record<string, string | number | null | undefined> = {
    instructorName: draft.selections.schedule?.instructor?.trim(),
    latitude: draft.journey.coords?.lat ?? null,
    longitude: draft.journey.coords?.lng ?? null,
    email: draft.email, location: draft.journey.location, course: draft.selections.course?.name,
    // One combined number in every price field (course + licence/RTO); itemised amounts stay in the notes.
    courseFee: noCharge ? null : draft.payment.total ?? draft.selections.quotedTotal ?? draft.selections.course?.price,
    expectedRevenue: noCharge ? null : draft.payment.total ?? draft.selections.quotedTotal ?? draft.selections.course?.price,
    priceOffered: noCharge ? null : draft.payment.total ?? draft.selections.quotedTotal ?? draft.selections.course?.price,
    licence4W: draft.journey.licence4W === "dl" ? "yes" : draft.journey.licence4W ? "no" : null,
    serviceType: cratioServiceType(draft.selections.licenceService,
      Boolean(draft.selections.course) || ["ll", "dl"].includes(draft.journey.licence4W ?? ""), draft.journey.licence4W === "none"),
    licenceService: draft.selections.licenceService, serviceable: String(draft.journey.serviceable ?? ""),
    status2W: draft.journey.twoWheeler.has == null ? null : draft.journey.twoWheeler.has ? "yes" : "no",
    paidAmount: draft.payment.amount,
    paymentStatus: draft.payment.status, bookingId: draft.payment.bookingId, callbackTime: draft.callback.preferredTime,
    paymentId: String(paymentEvent?.details.paymentId ?? paymentEvent?.details.payment_id ?? ""),
    schedule: draft.selections.schedule ? JSON.stringify(draft.selections.schedule) : null,
    source: dp?.source, campaign: dp?.campaign ?? draft.attribution.campaign, campaignContent: draft.attribution.content, medium: draft.attribution.medium,
  };
  const labels = { instructorName: "Instructor Name", latitude: "Latitude", longitude: "Longitude", email: "Email Address", location: "Customer Location", course: "Course Applicable", courseFee: "Course Fee",
    expectedRevenue: "Expected Revenue", priceOffered: "Price Offered", licence4W: "4 Wheeler DL", serviceType: "Service Type", source: "Source", campaign: "Campaign Name", campaignContent: "Campaign Content", medium: "Medium", ...fields };
  for (const [key, label] of Object.entries(labels)) {
    const value = values[key];
    if (label && value != null && value !== "" && !Object.hasOwn(lead, label)) lead[label] = value;
  }
  return lead;
}

type RestResult = { kind: "ok" | "http_error" | "unclear"; status: number; body: string; error?: string };

export function createFunnelRestClient(base: string, key: string, fetchFn: typeof fetch) {
  const endpoint = new URL(base.replace(/\/$/, "") + "/api/leads");
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error("Cratio requires an HTTPS API base URL");
  const checkedOptions = new Set<string>();
  async function call(payload: Record<string, unknown>) {
    const res = await fetchFn(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  const eq = (field: string, value: string) => ({ field, operator: "=", value });
  async function search(filters: ReturnType<typeof eq>[]) {
    const r = await call({ displayfields: ["Form ID", "Mobile Number", "Lead Source", "Lead Stage", "Customer Path", "Drop Off Stage"], numofrecords: 10, filters });
    if (r.status !== 200 || !Array.isArray(r.data?.data) || r.data?.warnings?.length) throw new Error("Cratio search or option validation failed (HTTP " + r.status + ")");
    return r.data.data as Array<Record<string, unknown>>;
  }
  return async (record: ReturnType<typeof funnelRestRecord>, knownId?: string | null, allowCreate = true): Promise<RestResult> => {
    try {
      const phone = String(record["Mobile Number"]).slice(-10);
      const candidates = new Map<string, Record<string, unknown>>();
      const filters = knownId ? [eq("Form ID", knownId)] : [eq("Mobile Number", "+91" + phone), eq("Mobile Number", phone), eq("Mobile Number", "91" + phone)];
      for (const filter of filters) {
        for (const lead of await search([filter])) {
          const id = lead["Form ID"];
          if (typeof id === "string" && String(lead["Mobile Number"] ?? "").replace(/\D/g, "").slice(-10) === phone && (!knownId || id === knownId)) candidates.set(id, lead);
        }
      }
      const matching = [...candidates].filter(([id, lead]) => id === knownId || lead["Lead Source"] === CUSTOMER_FUNNEL_SOURCE);
      if (matching.length > 1 || (candidates.size && !matching.length) || (knownId && matching.length !== 1)) {
        return { kind: "unclear", status: 409, body: "", error: "Existing Cratio lead needs identity/source reconciliation" };
      }
      const [id, current] = matching[0] ?? [];
      if (!id && !allowCreate) return { kind: "unclear", status: 409, body: "", error: "Earlier Cratio delivery needs reconciliation" };
      if (typeof current?.["Customer Path"] === "string") {
        const lines = (current["Customer Path"] + "\n" + record["Customer Path"]).split("\n").filter(Boolean);
        record["Customer Path"] = [...new Set(lines)].sort().join("\n");
      }
      if (current && PAID_STAGES.includes(String(current["Lead Stage"]))) {
        delete record["Lead Stage"];
        record["Drop Off Stage"] = null;
      }
      for (const field of ["Lead Source", "Lead Stage"]) {
        const option = record[field];
        if (typeof option !== "string") continue;
        const cacheKey = field + "|" + option;
        if (checkedOptions.has(cacheKey)) continue;
        const matched = await search([eq(field, option)]);
        if (matched.some((lead) => lead[field] !== option)) throw new Error("Cratio did not validate the configured option for " + field);
        checkedOptions.add(cacheKey);
      }
      const result = await call(id ? { ...record, "Form ID": id } : record);
      if (result.status !== 200 && result.status !== 201) {
        return { kind: result.status >= 500 ? "unclear" : "http_error", status: result.status, body: "", error: "Cratio write refused (HTTP " + result.status + ")" };
      }
      const resultId = result.data?.["Form ID"];
      if (!resultId || (id && resultId !== id) || result.data?.warnings?.length || result.data?.error || (!id && result.data?.action !== "created")) {
        const warnings = Array.isArray(result.data?.warnings) ? result.data.warnings.map(String).join("; ").slice(0, 450) : "";
        return { kind: "unclear", status: result.status, body: resultId && (!id || resultId === id) ? JSON.stringify({ "Form ID": resultId }) : "", error: warnings || "Cratio did not confirm the expected create or update" };
      }
      return { kind: "ok", status: result.status, body: JSON.stringify({ "Form ID": resultId }) };
    } catch (error) {
      return { kind: "unclear", status: 0, body: "", error: error instanceof Error ? error.message : String(error) };
    }
  };
}
