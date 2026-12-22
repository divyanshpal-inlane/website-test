// Page 1 qualification -> the request the server understands. The SERVER decides eligibility, mandatory services and
// prices (rto-quote / create-booking run the same engine); this file only shapes the customer's answers and keeps the
// legacy licence fields the rest of the funnel still reads in step with them.

export const SERVICES = {
  CLASSES_ONLY: "CLASSES_ONLY",
  CLASSES_AND_RTO: "CLASSES_AND_RTO",
  RTO_ONLY: "RTO_ONLY",
};

export const SERVICE_OPTIONS = [
  { value: SERVICES.CLASSES_ONLY, title: "Classes only", description: "I want to learn driving." },
  { value: SERVICES.CLASSES_AND_RTO, title: "Classes + RTO services", description: "I want driving classes along with licence-related or RTO services." },
  { value: SERVICES.RTO_ONLY, title: "RTO services only", description: "I only need driving licence or RTO-related services." },
];

export const LICENCE_OPTIONS = [
  { value: "none", label: "No licence yet" },
  { value: "ll", label: "Learner's licence (LL)" },
  { value: "dl", label: "Driving licence (DL)" },
];

export const VEHICLE_LABEL = { "2W": "Two-wheeler (2W)", "4W": "Four-wheeler (4W)" };

// Issuing state: two-letter RTO state code (the server expects exactly this).
export const INDIAN_STATES = [
  ["KA", "Karnataka"], ["AN", "Andaman and Nicobar Islands"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"], ["AS", "Assam"],
  ["BR", "Bihar"], ["CH", "Chandigarh"], ["CG", "Chhattisgarh"], ["DD", "Dadra and Nagar Haveli and Daman and Diu"], ["DL", "Delhi"],
  ["GA", "Goa"], ["GJ", "Gujarat"], ["HR", "Haryana"], ["HP", "Himachal Pradesh"], ["JK", "Jammu and Kashmir"], ["JH", "Jharkhand"],
  ["KL", "Kerala"], ["LA", "Ladakh"], ["LD", "Lakshadweep"], ["MP", "Madhya Pradesh"], ["MH", "Maharashtra"], ["MN", "Manipur"],
  ["ML", "Meghalaya"], ["MZ", "Mizoram"], ["NL", "Nagaland"], ["OD", "Odisha"], ["PY", "Puducherry"], ["PB", "Punjab"],
  ["RJ", "Rajasthan"], ["SK", "Sikkim"], ["TN", "Tamil Nadu"], ["TS", "Telangana"], ["TR", "Tripura"], ["UP", "Uttar Pradesh"],
  ["UK", "Uttarakhand"], ["WB", "West Bengal"],
].map(([code, name]) => ({ code, name }));

export const includesClasses = (form) => Boolean(form?.service) && form.service !== SERVICES.RTO_ONLY;

/**
 * Classes without any licence: we do not teach someone who holds neither a learner's nor a driving licence. They get the
 * learner's licence first (the request goes to the LL -> DL pipeline) and the classes are scheduled afterwards.
 */
export const needsLicenceFirst = (form) => includesClasses(form) && form?.licences?.["4W"]?.status === "none";

/** Does this journey pick instructor slots now? Never for RTO only, and never for a learner with no licence yet. */
export const usesSlots = (form) => (form?.service ? includesClasses(form) && !needsLicenceFirst(form) : form?.has_a_DL === true);

/** In the activation zone without instructor coverage, both licence options for classes use the same deposit flow. */
export const needsLocationDeposit = (form) =>
  form?.inActivationZone === true && form.serviceable !== true && (usesSlots(form) || needsLicenceFirst(form));

/** The vehicles that matter: classes are four-wheeler, so classes-only is always 4W and classes + RTO always includes it. */
export function effectiveVehicles(service, vehicles) {
  const v = Array.isArray(vehicles) ? [...new Set(vehicles)].filter((x) => x === "2W" || x === "4W") : [];
  if (service === SERVICES.CLASSES_ONLY) return ["4W"];
  if (service === SERVICES.CLASSES_AND_RTO && !v.includes("4W")) return ["4W", ...v].sort();
  return v.sort();
}

/** The qualification the server wants, or null while any answer is missing. */
export function buildQualification(form) {
  if (!form?.service) return null;
  const vehicles = effectiveVehicles(form.service, form.vehicles);
  if (vehicles.length === 0) return null;
  const licences = {};
  for (const v of vehicles) {
    const l = form.licences?.[v];
    if (!l || !["none", "ll", "dl"].includes(l.status)) return null;
    if (l.status === "none") licences[v] = { status: "none", state: null };
    else if (form.service === SERVICES.CLASSES_ONLY) licences[v] = { status: l.status, state: null }; // classes only: the state is not asked
    else if (typeof l.state === "string" && /^[A-Z]{2}$/.test(l.state)) licences[v] = { status: l.status, state: l.state };
    else return null;
  }
  // "Bring my own LL": a customer with no 4W licence who will arrange their own learner's licence (no LL service in the price).
  const ownLicence = form.arrangesOwnLL === true && form.service === SERVICES.CLASSES_AND_RTO && licences["4W"]?.status === "none";
  return { service: form.service, vehicles, licences, ...(ownLicence ? { ownLicence: true } : {}) };
}

export const qualificationComplete = (form) => buildQualification(form) !== null;

/** Same mapping as the server's legacyLicenceFields: the old fields the booking engine and the Learner record use. */
export function legacyFields(q) {
  const four = q.licences["4W"];
  const two = q.licences["2W"];
  const has_a_DL = four?.status === "dl";
  let twoWheelerLicenseState = null;
  let kaLicence = null;
  if (!has_a_DL && two) {
    twoWheelerLicenseState = two.status === "dl" ? "active_dl" : two.status === "ll" ? "ll_only" : "none";
    kaLicence = two.status === "none" ? null : two.state === "KA";
  }
  return { has_a_DL, twoWheelerLicenseState, kaLicence };
}

const CASE_FOR_SERVICE = { CLASSES_ONLY: "classes_only", CLASSES_AND_RTO: "course_rto", RTO_ONLY: "rto_only" };

/**
 * Everything form-level that follows from the answers: the legacy licence fields and a provisional case type (the server
 * derives the final one). Call after every change to service / vehicles / licences.
 */
export function derivedFormPatch(next) {
  const q = buildQualification(next);
  if (!q) return { caseType: CASE_FOR_SERVICE[next.service] ?? "course_rto" };
  return { ...legacyFields(q), caseType: CASE_FOR_SERVICE[q.service] };
}

/** A stable key for "the answers changed" (effects, quote cache). */
export const qualificationKey = (q) => (q ? JSON.stringify(q) : "");
