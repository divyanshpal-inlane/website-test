// Dynamic service selection: which RTO services a customer may buy, which are mandatory, and what they cost.
//
// ONE implementation, used by the `rto-quote` function (live price on page 2) and by `create-booking` (which
// recomputes everything before an order exists, so nothing the browser says about prices, eligibility or mandatory
// services is trusted).
//
// The catalogue is data (`booking_addons` rows: vehicle, category, requires_ll, bundles_ll ...), so a new service or a new
// price needs no code change. The RULES below are the ones the existing funnel and Operations already use; where the
// business has not confirmed a rule it is a setting (app_settings.rto_rules), not a hidden assumption:
//   * home_state                     the state Inlane files in (default KA)
//   * migration_for_other_state_ll   a DL service on an LL issued in another state needs the migration service first
//
// Vehicle categories are always judged independently: a 2W licence never satisfies a 4W requirement or the reverse.

export type Service = "CLASSES_ONLY" | "CLASSES_AND_RTO" | "RTO_ONLY";
export type Vehicle = "2W" | "4W";
export type LicStatus = "none" | "ll" | "dl";

export const SERVICES: Service[] = ["CLASSES_ONLY", "CLASSES_AND_RTO", "RTO_ONLY"];
export const VEHICLES: Vehicle[] = ["2W", "4W"];

export interface Licence {
  status: LicStatus;
  /** Issuing state code (e.g. "KA"). Required when status is ll or dl. */
  state: string | null;
}

export interface Qualification {
  service: Service;
  /** Vehicle categories the customer is asking about. Classes are 4-wheeler, so CLASSES_ONLY is always ["4W"]. */
  vehicles: Vehicle[];
  licences: Partial<Record<Vehicle, Licence>>;
  /**
   * "Bring my own LL": a customer with no 4W licence who will arrange their own learner's licence. Classes only, so no LL (or
   * LL+DL) service is added to the price; our team contacts them to schedule once the LL is ready. Only meaningful with
   * CLASSES_AND_RTO and no 4W licence; anywhere else it is ignored.
   */
  ownLicence?: boolean;
}

export interface CatalogueRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  price: number;
  active: boolean;
  sort_order: number;
  vehicle_type: Vehicle | null;
  service_category: "LEARNING_LICENSE" | "LL_TO_DL" | "DRIVING_LICENSE" | "STATE_MIGRATION" | "ADDRESS_MIGRATION" | null;
  requires_ll: boolean;
  required_ll_vehicle_type: Vehicle | null;
  requires_same_state_ll: boolean;
  requires_migration: boolean;
  bundles_ll: boolean;
  price_is_placeholder: boolean;
}

export interface RtoRules {
  homeState: string;
  migrationForOtherStateLl: boolean;
  allowPlaceholderPrices: boolean;
}

export const DEFAULT_RTO_RULES: RtoRules = { homeState: "KA", migrationForOtherStateLl: true, allowPlaceholderPrices: false };

export function readRtoRules(raw: unknown): RtoRules {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const home = typeof v.home_state === "string" && /^[A-Za-z]{2}$/.test(v.home_state.trim()) ? v.home_state.trim().toUpperCase() : DEFAULT_RTO_RULES.homeState;
  return {
    homeState: home,
    migrationForOtherStateLl: v.migration_for_other_state_ll === false ? false : true,
    allowPlaceholderPrices: v.allow_placeholder_prices === true,
  };
}

/** The catalogue as the engine sees it: active rows, plus placeholder-priced rows only when the setting allows them. */
export function usableCatalogue(rows: CatalogueRow[], rules: RtoRules): CatalogueRow[] {
  return rows
    .filter((r) => r.code.startsWith("rto_") && r.code !== "rto_assistance")
    .filter((r) => (r.price_is_placeholder ? rules.allowPlaceholderPrices : r.active))
    .sort((a, b) => a.sort_order - b.sort_order);
}

// ───────────────────────── qualification ─────────────────────────

export type Validation<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

const STATE_RE = /^[A-Z]{2}$/;

export function normalizeQualification(raw: unknown): Validation<Qualification> {
  const bad = (message: string): Validation<Qualification> => ({ ok: false, code: "qualification_invalid", message });
  if (!raw || typeof raw !== "object") return bad("Tell us what you need and which licence you hold.");
  const q = raw as Record<string, unknown>;
  const service = typeof q.service === "string" ? (q.service as Service) : null;
  if (!service || !SERVICES.includes(service)) return bad("Choose what you are looking for.");

  // Classes are four-wheeler classes: the licence that matters for them is the 4W one.
  let vehicles: Vehicle[] = Array.isArray(q.vehicles) ? [...new Set(q.vehicles.map(String))].filter((v): v is Vehicle => VEHICLES.includes(v as Vehicle)) : [];
  if (service === "CLASSES_ONLY") vehicles = ["4W"];
  if (service === "CLASSES_AND_RTO" && !vehicles.includes("4W")) vehicles = ["4W", ...vehicles];
  if (vehicles.length === 0) return bad("Choose a two-wheeler, a four-wheeler or both.");
  vehicles.sort();

  const licencesIn = (q.licences && typeof q.licences === "object" ? q.licences : {}) as Record<string, unknown>;
  const licences: Partial<Record<Vehicle, Licence>> = {};
  for (const v of vehicles) {
    const l = (licencesIn[v] && typeof licencesIn[v] === "object" ? licencesIn[v] : null) as Record<string, unknown> | null;
    const status = l && typeof l.status === "string" ? (l.status as LicStatus) : null;
    if (!status || !["none", "ll", "dl"].includes(status)) return bad(`Tell us whether you hold a licence for ${v === "2W" ? "a two-wheeler" : "a four-wheeler"}.`);
    if (status === "none") {
      licences[v] = { status, state: null };
      continue;
    }
    const state = typeof l!.state === "string" ? l!.state.trim().toUpperCase() : "";
    // Classes only never looks at where the licence was issued, so it is not asked; any other journey needs it.
    if (service === "CLASSES_ONLY") {
      licences[v] = { status, state: STATE_RE.test(state) ? state : null };
      continue;
    }
    if (!STATE_RE.test(state)) return bad(`Tell us which state issued your ${v} licence.`);
    licences[v] = { status, state };
  }
  const ownLicence = q.ownLicence === true && service === "CLASSES_AND_RTO" && licences["4W"]?.status === "none";
  return { ok: true, value: { service, vehicles, licences, ...(ownLicence ? { ownLicence: true } : {}) } };
}

// ───────────────────────── resolution ─────────────────────────

export interface Line {
  key: string;
  addonId: string;
  code: string;
  name: string;
  description: string | null;
  vehicle: Vehicle | null;
  category: CatalogueRow["service_category"];
  price: number;
  /** The service's own catalogue price, even when a bundle already covers it (what the customer would pay for it alone). */
  listPrice: number;
  mandatory: boolean;
  /** Why this is offered / why it is mandatory (customer-facing). */
  reason: string;
  /** Set when a bundle already covers it: the line stays visible but is not charged twice. */
  includedIn: string | null;
  placeholderPrice: boolean;
}

export interface Offer extends Line {
  selected: boolean;
}

export interface Resolution {
  service: Service;
  /** Everything the customer may pick (including mandatory ones, flagged). */
  offers: Offer[];
  /** What will be charged: mandatory + valid optional selections, no duplicates. */
  lines: Line[];
  /** Optional selections that are no longer valid (stale) and were dropped. */
  dropped: Array<{ key: string; reason: string }>;
  rtoTotal: number;
  /** True when the journey needs at least one RTO service and none is selected yet. */
  needsSelection: boolean;
  /** Explanations shown above the services (e.g. "Your 4W LL is from another state"). */
  notes: string[];
}

const llFor = (cat: CatalogueRow[], v: Vehicle) => cat.find((r) => r.service_category === "LEARNING_LICENSE" && r.vehicle_type === v) ?? null;
const bundleFor = (cat: CatalogueRow[], v: Vehicle) => cat.find((r) => r.service_category === "LL_TO_DL" && r.bundles_ll && r.vehicle_type === v) ?? null;
const dlFor = (cat: CatalogueRow[], v: Vehicle) => cat.find((r) => r.service_category === "DRIVING_LICENSE" && r.vehicle_type === v) ?? null;
const migrationRow = (cat: CatalogueRow[]) => cat.find((r) => r.service_category === "STATE_MIGRATION" || r.service_category === "ADDRESS_MIGRATION") ?? null;

function toLine(r: CatalogueRow, vehicle: Vehicle | null, mandatory: boolean, reason: string, includedIn: string | null = null): Line {
  return {
    key: r.code,
    addonId: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    vehicle: r.vehicle_type ?? vehicle,
    category: r.service_category,
    price: includedIn ? 0 : Number(r.price),
    listPrice: Number(r.price),
    mandatory,
    reason,
    includedIn,
    placeholderPrice: r.price_is_placeholder,
  };
}

const vName = (v: Vehicle) => (v === "2W" ? "two-wheeler" : "four-wheeler");

/**
 * The whole decision, from the qualification and the customer's optional picks.
 * `selected` holds service codes (optional ones only: mandatory services are added here and cannot be removed).
 */
export function resolveRto(q: Qualification, selected: string[], catalogueRows: CatalogueRow[], rules: RtoRules): Resolution {
  const cat = usableCatalogue(catalogueRows, rules);
  const home = rules.homeState;
  const wantsClasses = q.service !== "RTO_ONLY";
  const offersByKey = new Map<string, Line>(); // optional offers
  const mandatoryByKey = new Map<string, Line>(); // forced by a rule
  const notes: string[] = [];
  const migrationNeeds: Vehicle[] = []; // vehicles whose licence is from another state

  for (const v of q.vehicles) {
    const lic = q.licences[v]!;
    const sameState = lic.state === home;
    const ll = llFor(cat, v);
    const bundle = bundleFor(cat, v);
    const dl = dlFor(cat, v);
    const classLicence = wantsClasses && v === "4W"; // classes are four-wheeler classes

    if (lic.status === "none" && classLicence && q.ownLicence) {
      // Bring my own LL: nothing to buy for the licence (no mandatory LL, no LL+DL offer).
      continue;
    }
    if (lic.status === "none") {
      if (classLicence && ll) {
        mandatoryByKey.set(ll.code, toLine(ll, v, true, "A learner's licence is required before you can start four-wheeler classes, so it is included."));
      } else if (ll) {
        offersByKey.set(ll.code, toLine(ll, v, false, `You do not hold a ${vName(v)} licence yet.`));
      }
      if (bundle) offersByKey.set(bundle.code, toLine(bundle, v, false, `Learner's licence and driving licence together for a ${vName(v)}.`));
      continue;
    }

    if (lic.status === "ll") {
      if (dl) {
        const needsMigration = !sameState && rules.migrationForOtherStateLl;
        offersByKey.set(
          dl.code,
          toLine(dl, v, false, needsMigration ? `Your ${v} learner's licence is from another state, so a state migration is added before the driving licence.` : `Driving licence for your ${v} learner's licence.`),
        );
      }
      if (!sameState) migrationNeeds.push(v);
      continue;
    }

    // lic.status === "dl": a valid DL needs no LL or DL service (Rule 5). Another state's DL may need the migration.
    if (!sameState) migrationNeeds.push(v);
  }

  // Classes only: the only RTO item is the mandatory learner's licence. Nothing optional is shown or accepted.
  if (q.service === "CLASSES_ONLY") offersByKey.clear();

  const mig = q.service === "CLASSES_ONLY" ? null : migrationRow(cat);
  if (mig && migrationNeeds.length > 0) {
    offersByKey.set(mig.code, toLine(mig, null, false, `Your ${migrationNeeds.join(" and ")} licence is from another state. This moves it to ${home}.`));
    notes.push(`Your ${migrationNeeds.join(" and ")} licence was issued outside ${home}.`);
  }

  // Optional picks: keep only what is genuinely offered (a stale pick is dropped, never silently charged).
  const dropped: Resolution["dropped"] = [];
  const chosen = new Set<string>();
  for (const key of [...new Set(selected.map(String))]) {
    if (mandatoryByKey.has(key)) continue; // already forced; not an optional pick
    if (offersByKey.has(key)) chosen.add(key);
    else dropped.push({ key, reason: "No longer available for your licence details." });
  }

  // Dependencies of the picks.
  for (const key of [...chosen]) {
    const r = cat.find((c) => c.code === key)!;
    // A bundle already includes its LL and DL: anything else for that vehicle would be a double charge.
    if (r.bundles_ll && r.vehicle_type) {
      for (const other of [...chosen]) {
        const o = cat.find((c) => c.code === other)!;
        if (o.code !== r.code && o.vehicle_type === r.vehicle_type && (o.service_category === "LEARNING_LICENSE" || o.service_category === "DRIVING_LICENSE")) {
          chosen.delete(other);
          dropped.push({ key: other, reason: `Already included in ${r.name}.` });
        }
      }
      const mand = [...mandatoryByKey.values()].find((m) => m.vehicle === r.vehicle_type && m.category === "LEARNING_LICENSE");
      if (mand) mandatoryByKey.set(mand.key, { ...mand, price: 0, includedIn: r.name, reason: `Included in ${r.name}.` });
    }
    // A DL service needs the matching LL.
    if (r.service_category === "DRIVING_LICENSE" && r.requires_ll && r.vehicle_type) {
      const v = r.vehicle_type;
      const lic = q.licences[v];
      if (lic && lic.status === "none") {
        const ll = llFor(cat, v);
        if (ll && !mandatoryByKey.has(ll.code)) mandatoryByKey.set(ll.code, toLine(ll, v, true, `A ${vName(v)} learner's licence is needed before the ${vName(v)} driving licence.`));
      }
      // Same-state LL: an LL from another state needs the migration first.
      if (lic && lic.status === "ll" && lic.state !== home && rules.migrationForOtherStateLl && mig) {
        mandatoryByKey.set(mig.code, toLine(mig, null, true, `Your ${v} learner's licence is from another state, so it must be migrated before the driving licence.`));
        chosen.delete(mig.code); // it is now mandatory, not an optional pick
      }
    }
  }

  // Assemble: mandatory first, then the optional picks, in catalogue order.
  const lines: Line[] = [...mandatoryByKey.values()];
  for (const key of chosen) lines.push(offersByKey.get(key)!);
  const order = (code: string) => cat.find((c) => c.code === code)!.sort_order;
  lines.sort((a, b) => Number(b.mandatory) - Number(a.mandatory) || order(a.code) - order(b.code));

  const offers: Offer[] = [
    ...[...mandatoryByKey.values()].map((l) => ({ ...l, selected: true })),
    ...[...offersByKey.values()].filter((o) => !mandatoryByKey.has(o.key)).map((o) => ({ ...o, selected: chosen.has(o.key) })),
  ].sort((a, b) => Number(b.mandatory) - Number(a.mandatory) || order(a.code) - order(b.code));

  const rtoTotal = lines.reduce((sum, l) => sum + l.price, 0);
  const needsSelection = q.service === "RTO_ONLY" && lines.length === 0;
  return { service: q.service, offers, lines, dropped, rtoTotal, needsSelection, notes };
}

/**
 * The server's gate before an order exists: the customer's final picks must all be valid, and an RTO-only
 * journey must contain at least one service.
 */
export function validateSelection(res: Resolution): Validation<Resolution> {
  if (res.dropped.length > 0) {
    return { ok: false, code: "rto_selection_invalid", message: "Some of the selected services no longer apply to your licence details. Please review your selection." };
  }
  if (res.needsSelection) {
    return { ok: false, code: "rto_service_required", message: "Please choose at least one RTO service to continue." };
  }
  return { ok: true, value: res };
}

/** The booking case type the existing booking engine understands. */
export function caseTypeFor(q: Qualification, res: Resolution): "classes_only" | "course_rto" | "rto_only" {
  if (q.service === "RTO_ONLY") return "rto_only";
  if (q.service === "CLASSES_AND_RTO") return "course_rto";
  // Classes only, but a mandatory learner's licence is bought with the classes: that is a course with RTO paperwork.
  return res.lines.length > 0 ? "course_rto" : "classes_only";
}

/** Whether the journey includes driving classes (never for RTO only: no slot, no soft hold, no class booking). */
export function includesClasses(q: Qualification): boolean {
  return q.service !== "RTO_ONLY";
}

/**
 * Whether classes are scheduled NOW (slots, hold, lessons). Not without a licence: we do not teach someone who holds no
 * learner's or driving licence, so their request goes to the LL -> DL pipeline, the learner's licence is made first, and
 * the classes are scheduled afterwards. A learner's licence (LL) is enough to be scheduled.
 */
export function schedulesClassesNow(q: Qualification): boolean {
  return includesClasses(q) && q.licences["4W"]?.status !== "none";
}

/** The legacy licence fields the existing booking engine and the Learner record use. */
export function legacyLicenceFields(q: Qualification): { has_a_DL: boolean; twoWheelerLicenseState: "none" | "ll_only" | "active_dl" | null; kaLicence: boolean | null } {
  const four = q.licences["4W"];
  const two = q.licences["2W"];
  const has_a_DL = four?.status === "dl";
  let twoWheelerLicenseState: "none" | "ll_only" | "active_dl" | null = null;
  let kaLicence: boolean | null = null;
  if (!has_a_DL && two) {
    twoWheelerLicenseState = two.status === "dl" ? "active_dl" : two.status === "ll" ? "ll_only" : "none";
    kaLicence = two.status === "none" ? null : two.state === "KA";
  }
  return { has_a_DL, twoWheelerLicenseState, kaLicence };
}

/** The board ticks Operations sees on the LL -> DL pipeline ("Services on this application"), per purchased code. */
export const RTO_CODE_TO_BOARD_KEYS: Record<string, string[]> = {
  rto_2w_ll: ["ll", "ll_2w"],
  rto_4w_ll: ["ll", "ll_4w"],
  rto_4w_dl: ["dl", "dl_4w"],
};
