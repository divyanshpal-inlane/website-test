// Existing Cratio Service Type labels. A licence-first customer with no
// confirmed selection must not be reported as buying classes only.
export type LicenceService = "LL_DL" | "LL" | "OWN_LL";

export function licenceServiceForCodes(codes: readonly unknown[]): LicenceService | null {
  if (codes.includes("rto_4w_ll_dl")) return "LL_DL";
  if (codes.includes("rto_4w_ll")) return "LL";
  return null;
}

export function cratioServiceType(selection: LicenceService | null, hasClasses: boolean, licenceFirst = false): string {
  if (selection === "LL_DL") return hasClasses ? "4W DL+LL +Classes" : "4W DL+LL only";
  if (selection === "LL") return hasClasses ? "4W LL+Classes" : "4W LL only";
  return hasClasses && (!licenceFirst || selection === "OWN_LL") ? "4W learning" : "";
}
