// Funnel add-on code -> LL board service keys.
//
// The LL -> DL pipeline board (inlane-web-app `LL_SERVICES`, stored in
// ll_applications.services) ticks services by its own keys. The funnel stores
// the purchased add-on codes (rto_*), which the board cannot display. The
// funnel writes BOTH: the raw code (kept for audit/analytics) plus the matching
// board keys, so Ops see the purchased service on the existing board.
//
// Ops decisions (2026-11-06, Q7): the board should carry vehicle-specific ticks
// (2W LL, 2W DL, 4W LL, 4W DL) as well as the generic LL/DL ticks, and "Classes"
// is ticked when the customer bought a course together with an RTO service.
// Which address-change tick applies depends on the application type; the funnel
// only sells the "other state -> KA" DL address change.

export const FUNNEL_CODE_TO_LL_KEYS: Record<string, string[]> = {
  rto_2w_ll_dl: ["ll", "dl", "ll_2w", "dl_2w"],
  rto_2w_dl: ["dl", "dl_2w"],
  rto_4w_ll_dl: ["ll", "dl", "ll_4w", "dl_4w"],
  // Funnel copy: licence NOT from Karnataka -> address change + migration charges.
  rto_dl_address_change: ["dl_address_change_other_state"],
  // Service-selection flow: stand-alone LL / DL services get the vehicle-specific board ticks too.
  rto_2w_ll: ["ll", "ll_2w"],
  rto_4w_ll: ["ll", "ll_4w"],
  rto_4w_dl: ["dl", "dl_4w"],
};

/** Board key ticked when a course (classes) was bought together with an RTO service. */
export const LL_CLASSES_KEY = "classes";

/** Use the server's purchased quote snapshot, not mutable catalogue codes.
 * Null means a pre-quote booking; an empty quote is authoritative.
 */
export function purchasedRtoCodes(lines: unknown): string[] | null {
  if (!Array.isArray(lines)) return null;
  return [...new Set(lines.flatMap((line) => {
    const code = line?.code;
    return typeof code === "string" && code.startsWith("rto_") && !line.includedIn ? [code] : [];
  }))];
}

/**
 * Raw codes first (unchanged behaviour), then any mapped board keys,
 * de-duplicated. `includeClasses` adds the board's "Classes" tick (course +
 * RTO purchase). Existing services are always kept and never reordered.
 */
export function llServicesFor(
  codes: string[],
  existing: string[] = [],
  options: { includeClasses?: boolean } = {},
): string[] {
  const out: string[] = [];
  const add = (s: string) => {
    if (s && !out.includes(s)) out.push(s);
  };
  for (const s of existing) add(s);
  for (const c of codes) add(c);
  for (const c of codes) for (const k of FUNNEL_CODE_TO_LL_KEYS[c] ?? []) add(k);
  if (options.includeClasses && codes.length > 0) add(LL_CLASSES_KEY);
  return out;
}

/** A paid course with purchased 4W LL assistance must go to RTO before class scheduling. */
export function isLicenceFirstCourse(booking: {
  case_type?: string | null;
  course_id?: string | null;
  qualification?: { licences?: { "4W"?: { status?: string | null } } } | null;
  rto_lines?: unknown;
}, legacyCodes: string[] = []): boolean {
  return booking.case_type !== "rto_only" && Boolean(booking.course_id) &&
    booking.qualification?.licences?.["4W"]?.status === "none" &&
    (purchasedRtoCodes(booking.rto_lines) ?? legacyCodes).some((code) => code === "rto_4w_ll" || code === "rto_4w_ll_dl");
}

/** Services in `next` that were not already in `current` (for the "service added" note). */
export function addedServices(current: string[], next: string[]): string[] {
  return next.filter((s) => !current.includes(s));
}
