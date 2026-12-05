// The RTO service-selection engine: six journeys, vehicle independence, same-state / migration, mandatory vs optional,
// bundles (no double charge), changing answers, and the server-side gate.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_RTO_RULES,
  caseTypeFor,
  includesClasses,
  legacyLicenceFields,
  normalizeQualification,
  readRtoRules,
  resolveRto,
  schedulesClassesNow,
  usableCatalogue,
  validateSelection,
} from "../_shared/rtoEngine.ts";

const row = (code, name, price, o = {}) => ({
  id: `id-${code}`, code, name, description: `${name} description`, price, active: true, sort_order: 0,
  vehicle_type: null, service_category: null, requires_ll: false, required_ll_vehicle_type: null,
  requires_same_state_ll: false, requires_migration: false, bundles_ll: false, price_is_placeholder: false, ...o,
});
// Mirrors production: the four existing services keep their real prices; the three new ones are placeholders.
const CATALOGUE = [
  row("rto_2w_ll_dl", "2W LL + DL", 3000, { sort_order: 20, vehicle_type: "2W", service_category: "LL_TO_DL", bundles_ll: true }),
  row("rto_2w_dl", "2W DL", 2000, { sort_order: 21, vehicle_type: "2W", service_category: "DRIVING_LICENSE", requires_ll: true, required_ll_vehicle_type: "2W", requires_same_state_ll: true }),
  row("rto_4w_ll_dl", "4W LL + DL", 4000, { sort_order: 22, vehicle_type: "4W", service_category: "LL_TO_DL", bundles_ll: true }),
  row("rto_dl_address_change", "DL address change", 3799, { sort_order: 23, service_category: "STATE_MIGRATION" }),
  row("rto_2w_ll", "2W LL", 800, { sort_order: 30, active: false, price_is_placeholder: true, vehicle_type: "2W", service_category: "LEARNING_LICENSE" }),
  row("rto_4w_ll", "4W LL", 1000, { sort_order: 31, active: false, price_is_placeholder: true, vehicle_type: "4W", service_category: "LEARNING_LICENSE" }),
  row("rto_4w_dl", "4W DL", 2000, { sort_order: 32, active: false, price_is_placeholder: true, vehicle_type: "4W", service_category: "DRIVING_LICENSE", requires_ll: true, required_ll_vehicle_type: "4W", requires_same_state_ll: true }),
  row("rto_assistance", "Old assistance", 4000, { active: false }),
];
const RULES = { ...DEFAULT_RTO_RULES, allowPlaceholderPrices: true };

const Q = (service, licences, vehicles) => {
  const v = vehicles ?? Object.keys(licences);
  const r = normalizeQualification({ service, vehicles: v, licences });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
};
const L = (status, state = status === "none" ? null : "KA") => ({ status, state });
const res = (q, sel = [], rules = RULES) => resolveRto(q, sel, CATALOGUE, rules);
const codes = (r) => r.lines.map((l) => l.code);
const offerCodes = (r) => r.offers.map((o) => o.code);
const offer = (r, code) => r.offers.find((o) => o.code === code);

// ───────────────────────── qualification ─────────────────────────

test("qualification: classes are always four-wheeler; classes + RTO always includes 4W; RTO needs a vehicle", () => {
  assert.deepEqual(Q("CLASSES_ONLY", { "4W": L("none") }, ["2W", "4W"]).vehicles, ["4W"]);
  assert.deepEqual(Q("CLASSES_AND_RTO", { "4W": L("none"), "2W": L("none") }, ["2W"]).vehicles, ["2W", "4W"]);
  assert.equal(normalizeQualification({ service: "RTO_ONLY", vehicles: [], licences: {} }).ok, false);
  assert.equal(normalizeQualification({ service: "NOPE", vehicles: ["4W"], licences: {} }).ok, false);
});

test("qualification: a licence needs its own issuing state, per vehicle; states are never assumed equal", () => {
  assert.equal(normalizeQualification({ service: "RTO_ONLY", vehicles: ["4W"], licences: { "4W": { status: "ll" } } }).ok, false);
  assert.equal(normalizeQualification({ service: "RTO_ONLY", vehicles: ["4W"], licences: { "4W": { status: "ll", state: "Karnataka" } } }).ok, false, "a 2-letter state code");
  const both = normalizeQualification({ service: "RTO_ONLY", vehicles: ["2W", "4W"], licences: { "2W": { status: "dl", state: "ka" }, "4W": { status: "ll", state: "mh" } } });
  assert.equal(both.ok, true);
  assert.deepEqual([both.value.licences["2W"].state, both.value.licences["4W"].state], ["KA", "MH"]);
  assert.equal(normalizeQualification({ service: "RTO_ONLY", vehicles: ["2W", "4W"], licences: { "2W": L("none") } }).ok, false, "every chosen vehicle needs an answer");
});

test("classes only does not ask for the issuing state; every other journey still does", () => {
  const ok = normalizeQualification({ service: "CLASSES_ONLY", vehicles: ["4W"], licences: { "4W": { status: "ll" } } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.licences["4W"], { status: "ll", state: null });
  assert.equal(normalizeQualification({ service: "CLASSES_ONLY", vehicles: ["4W"], licences: { "4W": { status: "dl", state: "mh" } } }).value.licences["4W"].state, "MH", "a state that is sent is kept");
  assert.equal(normalizeQualification({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "ll" } } }).ok, false);
  assert.equal(normalizeQualification({ service: "RTO_ONLY", vehicles: ["4W"], licences: { "4W": { status: "dl" } } }).ok, false);
  // and the result is the same as ever: nothing to buy for an LL or DL holder, the LL for someone with none
  assert.equal(res(ok.value).lines.length, 0);
});

test("placeholder prices are only usable when the rule allows them", () => {
  const q = Q("RTO_ONLY", { "4W": L("none") });
  assert.deepEqual(offerCodes(res(q, [], { ...RULES, allowPlaceholderPrices: false })), ["rto_4w_ll_dl"]);
  assert.deepEqual(offerCodes(res(q)), ["rto_4w_ll_dl", "rto_4w_ll"]);
  assert.equal(usableCatalogue(CATALOGUE, RULES).some((r) => r.code === "rto_assistance"), false);
  assert.deepEqual(readRtoRules({ home_state: "ka", allow_placeholder_prices: true }), { homeState: "KA", migrationForOtherStateLl: true, allowPlaceholderPrices: true });
});

// ───────────────────────── the six journeys ─────────────────────────

test("J1 existing licence + classes only: no RTO anything, total = course fee", () => {
  for (const status of ["ll", "dl"]) {
    const q = Q("CLASSES_ONLY", { "4W": L(status) });
    const r = res(q);
    assert.deepEqual([r.lines.length, r.offers.length, r.rtoTotal], [0, 0, 0], status);
    assert.equal(caseTypeFor(q, r), "classes_only");
    assert.equal(includesClasses(q), true);
  }
});

test("J2 existing licence + classes + RTO: only eligible services, optional, no LL charged for a valid LL", () => {
  const ll = res(Q("CLASSES_AND_RTO", { "4W": L("ll") }));
  assert.deepEqual(offerCodes(ll), ["rto_4w_dl"]);
  assert.equal(ll.rtoTotal, 0, "nothing is charged until the customer picks");
  assert.equal(offer(ll, "rto_4w_dl").mandatory, false);
  assert.ok(!codes(ll).includes("rto_4w_ll"), "no LL for a valid eligible LL");
  const dl = res(Q("CLASSES_AND_RTO", { "4W": L("dl") }));
  assert.deepEqual(offerCodes(dl), [], "an existing valid DL needs no LL or DL service");
});

test("J3 existing licence + RTO only: services only, no classes", () => {
  const q = Q("RTO_ONLY", { "4W": L("ll") });
  assert.equal(includesClasses(q), false);
  const r = res(q, ["rto_4w_dl"]);
  assert.deepEqual([codes(r), r.rtoTotal, caseTypeFor(q, r)], [["rto_4w_dl"], 2000, "rto_only"]);
  assert.equal(validateSelection(res(q)).ok, false, "RTO only with nothing chosen cannot continue");
  assert.equal(validateSelection(res(q)).code, "rto_service_required");
});

test("J4 no licence + classes only: the 4W LL is mandatory, nothing else is shown", () => {
  const q = Q("CLASSES_ONLY", { "4W": L("none") });
  const r = res(q);
  assert.deepEqual(codes(r), ["rto_4w_ll"]);
  assert.deepEqual(offerCodes(r), ["rto_4w_ll"], "no other optional RTO service in this journey");
  assert.equal(r.lines[0].mandatory, true);
  assert.match(r.lines[0].reason, /required before you can start/);
  assert.equal(r.rtoTotal, 1000);
  assert.equal(caseTypeFor(q, r), "course_rto", "classes with a bought LL is a course with RTO paperwork for the booking engine");
  assert.equal(res(q, ["rto_4w_ll"]).lines.length, 1, "picking the mandatory LL again does not duplicate it");
  assert.deepEqual(res(q, ["rto_4w_ll_dl"]).dropped.map((d) => d.key), ["rto_4w_ll_dl"], "other services are not offered in classes only");
});

test("J5 no licence + classes + RTO: mandatory LL plus optional bundle; the bundle absorbs the LL (no double charge)", () => {
  const q = Q("CLASSES_AND_RTO", { "4W": L("none") });
  const base = res(q);
  assert.deepEqual(codes(base), ["rto_4w_ll"]);
  assert.deepEqual(offerCodes(base), ["rto_4w_ll", "rto_4w_ll_dl"]);
  assert.equal(offer(base, "rto_4w_ll_dl").mandatory, false);
  const withBundle = res(q, ["rto_4w_ll_dl"]);
  assert.equal(withBundle.rtoTotal, 4000, "the LL+DL bundle is charged once: its LL is not charged again");
  const ll = withBundle.lines.find((l) => l.code === "rto_4w_ll");
  assert.deepEqual([ll.price, ll.includedIn, ll.mandatory], [0, "4W LL + DL", true]);
  assert.deepEqual(withBundle.lines.map((l) => l.price).reduce((a, b) => a + b, 0), 4000);
});

test("J6 no licence + RTO only: nothing is added that was not asked for; a dependency is added only for a selected DL", () => {
  const q = Q("RTO_ONLY", { "4W": L("none") });
  const none = res(q);
  assert.deepEqual([none.lines.length, none.needsSelection], [0, true], "no unrelated LL is auto-added");
  assert.deepEqual(codes(res(q, ["rto_4w_ll"])), ["rto_4w_ll"]);
  assert.equal(res(q, ["rto_4w_ll_dl"]).rtoTotal, 4000);
  // A DL service on its own with no LL pulls in the LL it depends on (server-side rule), as a mandatory line.
  const r = resolveRto(q, ["rto_4w_dl"], CATALOGUE, RULES);
  assert.deepEqual(r.dropped.map((d) => d.key), ["rto_4w_dl"], "DL on its own is not offered without an LL, so a crafted pick is dropped, not charged");
});

// ───────────────────────── vehicles, state, migration ─────────────────────────

test("vehicle independence: a 2W LL never satisfies a 4W DL, and a 4W LL never satisfies a 2W DL", () => {
  const q = Q("RTO_ONLY", { "2W": L("ll"), "4W": L("none") });
  const r = res(q);
  assert.ok(offerCodes(r).includes("rto_2w_dl"));
  assert.ok(!offerCodes(r).includes("rto_4w_dl"), "4W DL is not offered on the strength of a 2W LL");
  assert.ok(offerCodes(r).includes("rto_4w_ll_dl") && offerCodes(r).includes("rto_4w_ll"));
  const q2 = Q("RTO_ONLY", { "2W": L("none"), "4W": L("ll") });
  const r2 = res(q2);
  assert.ok(offerCodes(r2).includes("rto_4w_dl") && !offerCodes(r2).includes("rto_2w_dl"));
});

test("2W LL -> 2W DL and 4W LL -> 4W DL (same state): the DL is offered, optional, no migration", () => {
  const two = res(Q("RTO_ONLY", { "2W": L("ll") }), ["rto_2w_dl"]);
  assert.deepEqual([codes(two), two.rtoTotal], [["rto_2w_dl"], 2000]);
  const four = res(Q("RTO_ONLY", { "4W": L("ll") }), ["rto_4w_dl"]);
  assert.deepEqual([codes(four), four.rtoTotal], [["rto_4w_dl"], 2000]);
  assert.ok(!codes(two).includes("rto_dl_address_change"));
});

test("different-state LL: choosing the DL adds the migration as a MANDATORY dependency and charges it", () => {
  const q = Q("RTO_ONLY", { "4W": L("ll", "MH") });
  const base = res(q);
  assert.deepEqual(offerCodes(base), ["rto_dl_address_change", "rto_4w_dl"].sort((a, b) => CATALOGUE.find((c) => c.code === a).sort_order - CATALOGUE.find((c) => c.code === b).sort_order));
  assert.equal(base.rtoTotal, 0);
  assert.match(base.notes[0], /outside KA/);
  const r = res(q, ["rto_4w_dl"]);
  assert.deepEqual(codes(r).sort(), ["rto_4w_dl", "rto_dl_address_change"].sort());
  assert.equal(r.lines.find((l) => l.code === "rto_dl_address_change").mandatory, true);
  assert.equal(r.rtoTotal, 2000 + 3799);
  // migration may also be picked on its own, then it is optional
  const solo = res(q, ["rto_dl_address_change"]);
  assert.deepEqual([codes(solo), solo.lines[0].mandatory, solo.rtoTotal], [["rto_dl_address_change"], false, 3799]);
});

test("migration is not added when it is not required (same state), and an existing other-state DL is offered it as optional", () => {
  assert.ok(!offerCodes(res(Q("RTO_ONLY", { "4W": L("ll", "KA") }))).includes("rto_dl_address_change"));
  const dlOther = res(Q("RTO_ONLY", { "4W": L("dl", "TN") }));
  assert.deepEqual(offerCodes(dlOther), ["rto_dl_address_change"]);
  assert.equal(dlOther.rtoTotal, 0, "optional: not charged until chosen");
  assert.ok(!offerCodes(res(Q("RTO_ONLY", { "4W": L("dl", "KA") }))).includes("rto_dl_address_change"));
});

test("the migration rule is a setting: switched off, an other-state LL needs no migration for the DL", () => {
  const q = Q("RTO_ONLY", { "4W": L("ll", "MH") });
  const r = resolveRto(q, ["rto_4w_dl"], CATALOGUE, { ...RULES, migrationForOtherStateLl: false });
  assert.deepEqual(codes(r), ["rto_4w_dl"]);
});

test("both vehicles, different states: judged separately, migration charged once", () => {
  const q = Q("RTO_ONLY", { "2W": L("dl", "MH"), "4W": L("ll", "KA") });
  const r = res(q, ["rto_4w_dl", "rto_dl_address_change"]);
  assert.deepEqual(codes(r).sort(), ["rto_4w_dl", "rto_dl_address_change"]);
  assert.equal(r.rtoTotal, 2000 + 3799);
  assert.ok(!codes(r).some((c) => c.startsWith("rto_2w")), "a valid 2W DL needs no 2W service");
});

// ───────────────────────── mandatory vs optional, changing answers ─────────────────────────

test("a mandatory service cannot be removed: sending an empty selection still returns it", () => {
  const q = Q("CLASSES_AND_RTO", { "4W": L("none") });
  for (const sel of [[], ["rto_4w_ll_dl"], ["rto_4w_ll_dl", "rto_4w_ll"]]) assert.ok(res(q, sel).lines.some((l) => l.code === "rto_4w_ll" && l.mandatory));
});

test("optional services select and deselect, and only selected ones are charged", () => {
  const q = Q("CLASSES_AND_RTO", { "4W": L("ll"), "2W": L("none") });
  const a = res(q, ["rto_2w_ll_dl"]);
  assert.equal(a.rtoTotal, 3000);
  const b = res(q, ["rto_2w_ll_dl", "rto_4w_dl"]);
  assert.equal(b.rtoTotal, 5000);
  const c = res(q, ["rto_4w_dl"]);
  assert.equal(c.rtoTotal, 2000);
  assert.equal(res(q, []).rtoTotal, 0);
});

test("duplicate picks and a bundle plus its parts are never charged twice", () => {
  const q = Q("RTO_ONLY", { "4W": L("none") });
  assert.equal(res(q, ["rto_4w_ll", "rto_4w_ll"]).rtoTotal, 1000);
  const both = res(q, ["rto_4w_ll_dl", "rto_4w_ll"]);
  assert.equal(both.rtoTotal, 4000);
  assert.deepEqual(both.dropped.map((d) => d.key), ["rto_4w_ll"]);
  assert.equal(validateSelection(both).ok, false, "the booking is refused with a stale pick, never silently charged");
});

test("changing the answers: no licence -> existing LL removes the mandatory LL and recomputes", () => {
  const none = res(Q("CLASSES_AND_RTO", { "4W": L("none") }));
  assert.equal(none.rtoTotal, 1000);
  const ll = res(Q("CLASSES_AND_RTO", { "4W": L("ll") }), ["rto_4w_ll"]);
  assert.equal(ll.rtoTotal, 0);
  assert.deepEqual(ll.dropped.map((d) => d.key), ["rto_4w_ll"], "the stale pick is reported so the page can drop it");
});

test("changing service: classes + RTO -> classes only drops optional RTO; -> RTO only keeps only valid RTO", () => {
  const sel = ["rto_2w_ll_dl"];
  const cr = res(Q("CLASSES_AND_RTO", { "4W": L("dl"), "2W": L("none") }), sel);
  assert.equal(cr.rtoTotal, 3000);
  const co = res(Q("CLASSES_ONLY", { "4W": L("dl") }), sel);
  assert.deepEqual([co.lines.length, co.rtoTotal, co.dropped.map((d) => d.key)], [0, 0, ["rto_2w_ll_dl"]]);
  const ro = res(Q("RTO_ONLY", { "2W": L("none"), "4W": L("dl") }), sel);
  assert.deepEqual([codes(ro), ro.rtoTotal], [["rto_2w_ll_dl"], 3000]);
});

test("changing vehicle category: a pick for a vehicle that is no longer chosen is dropped", () => {
  const r = res(Q("RTO_ONLY", { "4W": L("none") }), ["rto_2w_ll_dl"]);
  assert.deepEqual(r.dropped.map((d) => d.key), ["rto_2w_ll_dl"]);
});

test("classes + RTO with a 2W question: the mandatory LL is the 4W one (classes are four-wheeler), 2W is optional", () => {
  const q = Q("CLASSES_AND_RTO", { "4W": L("none"), "2W": L("none") });
  const r = res(q);
  assert.deepEqual(codes(r), ["rto_4w_ll"]);
  assert.ok(offerCodes(r).includes("rto_2w_ll_dl") && offerCodes(r).includes("rto_2w_ll"));
});

test("no licence = no classes yet: classes are scheduled only for a learner who holds an LL or a DL", () => {
  assert.equal(schedulesClassesNow(Q("CLASSES_ONLY", { "4W": L("none") })), false, "no licence: the LL is made first");
  assert.equal(schedulesClassesNow(Q("CLASSES_AND_RTO", { "4W": L("none"), "2W": L("none") })), false);
  assert.equal(schedulesClassesNow(Q("CLASSES_ONLY", { "4W": L("ll") })), true, "a learner's licence is enough");
  assert.equal(schedulesClassesNow(Q("CLASSES_ONLY", { "4W": L("dl") })), true);
  assert.equal(schedulesClassesNow(Q("CLASSES_AND_RTO", { "4W": L("ll", "MH"), "2W": L("none") })), true, "the 2W answer does not matter: classes are four-wheeler");
  assert.equal(schedulesClassesNow(Q("RTO_ONLY", { "4W": L("dl") })), false, "RTO only never schedules classes");
  // the licence is still bought with the classes
  const r = res(Q("CLASSES_ONLY", { "4W": L("none") }));
  assert.deepEqual(codes(r), ["rto_4w_ll"]);
});

test("legacy licence fields for the existing booking engine", () => {
  assert.deepEqual(legacyLicenceFields(Q("CLASSES_ONLY", { "4W": L("dl") })), { has_a_DL: true, twoWheelerLicenseState: null, kaLicence: null });
  assert.deepEqual(legacyLicenceFields(Q("RTO_ONLY", { "4W": L("ll"), "2W": L("dl", "MH") })), { has_a_DL: false, twoWheelerLicenseState: "active_dl", kaLicence: false });
  assert.deepEqual(legacyLicenceFields(Q("RTO_ONLY", { "2W": L("ll", "KA") })), { has_a_DL: false, twoWheelerLicenseState: "ll_only", kaLicence: true });
  assert.deepEqual(legacyLicenceFields(Q("CLASSES_ONLY", { "4W": L("none") })), { has_a_DL: false, twoWheelerLicenseState: null, kaLicence: null });
});

test("every line carries a price from the catalogue (never a constant), and prices follow the data", () => {
  const cheaper = CATALOGUE.map((c) => (c.code === "rto_4w_ll_dl" ? { ...c, price: 2500 } : c));
  const r = resolveRto(Q("RTO_ONLY", { "4W": L("none") }), ["rto_4w_ll_dl"], cheaper, RULES);
  assert.equal(r.rtoTotal, 2500);
  assert.equal(r.lines[0].addonId, "id-rto_4w_ll_dl");
});

// ───────── "Bring my own LL" ─────────
test("bring my own LL: classes with no learner's-licence service in the price", () => {
  const base = { service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "none" } } };
  const normal = resolveRto(normalizeQualification(base).value, [], CATALOGUE, RULES);
  assert.deepEqual(normal.lines.map((l) => l.code), ["rto_4w_ll"], "without it the LL is mandatory (existing rule)");
  const own = normalizeQualification({ ...base, ownLicence: true });
  assert.equal(own.value.ownLicence, true);
  const r = resolveRto(own.value, [], CATALOGUE, RULES);
  assert.deepEqual(r.lines, [], "nothing to buy: the price is the course alone");
  assert.equal(r.rtoTotal, 0);
  assert.deepEqual(r.offers, [], "no LL and no LL+DL offer either");
  assert.equal(validateSelection(r).ok, true);
  // picking an LL service while bringing your own is refused (the customer must choose one or the other)
  assert.equal(validateSelection(resolveRto(own.value, ["rto_4w_ll_dl"], CATALOGUE, RULES)).ok, false);
});

test("the own-LL flag only counts for classes + RTO with no 4W licence", () => {
  assert.equal(normalizeQualification({ service: "CLASSES_ONLY", vehicles: ["4W"], licences: { "4W": { status: "none" } }, ownLicence: true }).value.ownLicence, undefined);
  assert.equal(normalizeQualification({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "ll", state: "KA" } }, ownLicence: true }).value.ownLicence, undefined);
  assert.equal(normalizeQualification({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "dl", state: "KA" } }, ownLicence: true }).value.ownLicence, undefined);
  assert.equal(normalizeQualification({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "none" } }, ownLicence: "yes" }).value.ownLicence, undefined, "only a real true");
});
