// CRATIO ANCHORS — every place where the booking funnel's NEW "no 4W licence" branches need a Cratio lead.
//
// STATUS: NOT IMPLEMENTED ON PURPOSE. The lead names, stages and field mappings in the flow diagram are provisional and
// will be decided later, so nothing in this file talks to Cratio, builds a payload, reads a Cratio id or creates a lead
// (not even a test lead). Each function below is a labelled placeholder that does nothing and says so in its result.
// The rest of the flow (payment, DP, LL pipeline, OB form, Ops/Sales follow-up) works without Cratio.
//
// HOW TO FIND THEM:  grep -rn "CRATIO-ANCHOR" supabase/functions   (every call site carries that tag, with the anchor id).
// HOW TO REPLACE THEM LATER: implement the body of the function with the same name here; the call sites do not change.
// Use the existing, already configured Cratio ids and `cratioMapping.ts` (the one place for stage / source names);
// do not invent ids, and keep the final stage names configurable (app_settings), never hard-coded.
//
// What exists today and is NOT touched by this file: the Closed Won / DP Paid leads of the 4W LL and 4W DL class branches
// (licenceActions.ts, dpHandler.ts). Those were built earlier; only the NEW branches are anchored here.

export type CratioAnchorId =
  | "SALES_CALLBACK" // a visitor whose answers end in "Sales calls you back" (no 4W + no 2W, or 2W from another state)
  | "RTO_AND_CLASS_FULL_PAYMENT" // RTO + Class, in polygon, full payment taken
  | "RTO_AND_CLASS_DP_PAID" // RTO + Class, NOT in polygon, down payment taken: the DP-paid lead AND the extra lead, in parallel
  | "RTO_ONLY_FULL_PAYMENT" // RTO only, full payment taken
  | "DL_HOLDER_SALES_FOLLOW_UP"; // a 4W DL holder: 2W answer recorded, Sales offers 2W RTO / migration

export interface CratioAnchorResult {
  anchor: CratioAnchorId;
  /** Always "not_implemented" until the integration is built. */
  status: "not_implemented";
}

export interface AnchorContext {
  /** Whatever the call site knows; a future implementation decides what it needs. Never sent anywhere today. */
  [key: string]: unknown;
}

const notImplemented = (anchor: CratioAnchorId): CratioAnchorResult => ({ anchor, status: "not_implemented" });

/** CRATIO-ANCHOR SALES_CALLBACK. TODO(CRATIO): create the Sales-callback lead (provisional name/stage, configurable). */
export function cratioSalesCallbackLead(_ctx: AnchorContext): Promise<CratioAnchorResult> {
  return Promise.resolve(notImplemented("SALES_CALLBACK"));
}

/** CRATIO-ANCHOR RTO_AND_CLASS_FULL_PAYMENT. TODO(CRATIO): create the RTO + Class paid lead (provisional name/stage, configurable). */
export function cratioRtoAndClassFullPaymentLead(_ctx: AnchorContext): Promise<CratioAnchorResult> {
  return Promise.resolve(notImplemented("RTO_AND_CLASS_FULL_PAYMENT"));
}

/**
 * CRATIO-ANCHOR RTO_AND_CLASS_DP_PAID. TODO(CRATIO): create BOTH leads the diagram shows for this path, in parallel and
 * independently (the DP-paid lead and the additional one); a failure of one must not block the other or the payment.
 */
export function cratioRtoAndClassDpPaidLeads(_ctx: AnchorContext): Promise<CratioAnchorResult> {
  return Promise.resolve(notImplemented("RTO_AND_CLASS_DP_PAID"));
}

/** CRATIO-ANCHOR RTO_ONLY_FULL_PAYMENT. TODO(CRATIO): create the RTO only paid lead (provisional name/stage, configurable). */
export function cratioRtoOnlyFullPaymentLead(_ctx: AnchorContext): Promise<CratioAnchorResult> {
  return Promise.resolve(notImplemented("RTO_ONLY_FULL_PAYMENT"));
}

/** CRATIO-ANCHOR DL_HOLDER_SALES_FOLLOW_UP. TODO(CRATIO): create / update the lead for the DL holder's 2W RTO follow-up. */
export function cratioDlHolderSalesFollowUp(_ctx: AnchorContext): Promise<CratioAnchorResult> {
  return Promise.resolve(notImplemented("DL_HOLDER_SALES_FOLLOW_UP"));
}

/** Call an anchor without ever letting it affect the caller (a payment, a booking). */
export async function runAnchor(anchor: () => Promise<CratioAnchorResult>): Promise<CratioAnchorResult | null> {
  try {
    return await anchor();
  } catch (e) {
    console.error("cratio anchor failed (ignored)", e instanceof Error ? e.message : String(e));
    return null;
  }
}
