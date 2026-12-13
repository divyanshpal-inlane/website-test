// The ONE place that knows how the funnel's leads are described to Cratio: source, stage names and the "add services"
// filter. Nothing else in the code may hard-code these values (spec open item 4: the exact Cratio field mapping is not
// confirmed, so it is isolated here and overridable from app_settings.licence_flow.cratio without a deploy).
//
// The webhook keys themselves (name, phone, leadStage, additionalNotes ...) are the existing integration's
// (dpFlow.DEFAULT_CRATIO_KEYS); this module only chooses the VALUES.

import { cratioCourseOption } from "./cratioCourseOption.ts";
import { DEFAULT_CRATIO_KEYS } from "./dpFlow.ts";
import type { LeadStage, LicenceType } from "./licenceFlow.ts";
import { CUSTOMER_FUNNEL_SOURCE, STAGE } from "./cratioFunnelRest.ts";

export interface CratioMapping {
  /** "Web Funnel" / "website funnel". */
  source: string;
  stages: Record<LeadStage, string>;
  /** The service the lead is for. */
  serviceClasses: string;
  /** The "add services" filter: a marker field the sales team's saved filter selects on. */
  addServices: { key: string; value: string };
}

export const DEFAULT_CRATIO_MAPPING: CratioMapping = {
  source: CUSTOMER_FUNNEL_SOURCE,
  stages: { CLOSED_WON: STAGE.CLOSED_WON, DP_PAID: STAGE.DP_CLASSES },
  serviceClasses: "Classes",
  addServices: { key: "addServices", value: "Yes" },
};

const text = (v: unknown, max = 120): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);

export function readCratioMapping(raw: unknown): CratioMapping {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const stages = (v.stages && typeof v.stages === "object" ? v.stages : {}) as Record<string, unknown>;
  const add = (v.add_services && typeof v.add_services === "object" ? v.add_services : {}) as Record<string, unknown>;
  const key = text(add.key, 60);
  return {
    source: text(v.source) ?? DEFAULT_CRATIO_MAPPING.source,
    stages: {
      CLOSED_WON: text(stages.closed_won) ?? DEFAULT_CRATIO_MAPPING.stages.CLOSED_WON,
      DP_PAID: text(stages.dp_paid) ?? DEFAULT_CRATIO_MAPPING.stages.DP_PAID,
    },
    serviceClasses: text(v.service_classes) ?? DEFAULT_CRATIO_MAPPING.serviceClasses,
    addServices: {
      key: key && /^[A-Za-z0-9 _.-]+$/.test(key) ? key : DEFAULT_CRATIO_MAPPING.addServices.key,
      value: text(add.value, 60) ?? DEFAULT_CRATIO_MAPPING.addServices.value,
    },
  };
}

export interface FunnelLeadInput {
  name: string;
  email: string;
  phone10: string;
  stage: LeadStage;
  /** "OWN_LL" = a customer with no 4W licence who brings their own learner's licence (classes only). */
  licenceType: LicenceType | "OWN_LL";
  salesNote: string;
  additionalNote: string;
  locationLabel: string;
  course: { name: string; price: number | null; totalLessons: number | null } | null;
  amountPaid: number;
  paymentId: string;
  leadDateIso: string;
  attribution?: { utmSource?: string | null; utmMedium?: string | null; utmCampaign?: string | null };
}

/**
 * The flat webhook payload for both outcomes. `adName`, `serviceInterest` and `locality` are present because the
 * Cratio webhook only creates a lead when they are (it silently ignores a payload without them).
 * Empty values are left out. The sales-call task's note travels as the lead's next follow-up note.
 */
export function buildFunnelLead(i: FunnelLeadInput, mapping: CratioMapping = DEFAULT_CRATIO_MAPPING): Record<string, string> {
  const price = i.course?.price != null && Number.isFinite(i.course.price) ? String(Math.round(i.course.price)) : "";
  const K = DEFAULT_CRATIO_KEYS;
  const values: Array<[string, string]> = [
    [K.name, i.name],
    [K.email, i.email],
    [K.phone, `91${i.phone10}`],
    [K.leadStage, mapping.stages[i.stage]],
    [K.leadSource, mapping.source],
    [K.source, mapping.source],
    [K.leadDate, i.leadDateIso],
    [K.serviceInterest, i.course?.name ?? mapping.serviceClasses],
    [K.adName, `Website Funnel - ${i.stage === "CLOSED_WON" ? "Closed Won" : "DP Paid"}`],
    [K.locality, i.locationLabel],
    [K.customerLocation, i.locationLabel],
    [K.serviceType, mapping.serviceClasses],
    [K.fourWheelerDl, i.licenceType === "DL" ? "yes" : "no"],
    [K.courseApplicable, cratioCourseOption(i.course?.name, i.licenceType === "DL" ? "dl" : "ll")],
    [K.courseTenure, i.course?.totalLessons != null ? `${i.course.totalLessons} Hours` : ""],
    [K.courseFee, price],
    [K.priceOffered, price],
    [K.paymentAmount, String(Math.round(i.amountPaid))],
    [K.paymentId, i.paymentId],
    [K.additionalNotes, i.additionalNote],
    [K.nextFollowUpNotes, i.salesNote],
    [mapping.addServices.key, mapping.addServices.value],
  ];
  const out: Record<string, string> = {};
  for (const [k, v] of values) if (v !== "" && v != null) out[k] = v;
  if (i.attribution?.utmSource) out["utm_source"] = i.attribution.utmSource;
  if (i.attribution?.utmMedium) out["utm_medium"] = i.attribution.utmMedium;
  if (i.attribution?.utmCampaign) out["utm_campaign"] = i.attribution.utmCampaign;
  return out;
}
