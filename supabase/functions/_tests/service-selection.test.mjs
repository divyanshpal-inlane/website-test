// The page-1 helpers (browser side) must agree with the server engine, and the purchased services must tick the
// right boxes under "Services on this application" on the LL -> DL pipeline board.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SERVICES, buildQualification, derivedFormPatch, effectiveVehicles, includesClasses, legacyFields, needsLicenceFirst, qualificationComplete, usesSlots } from "../../../src/utils/serviceSelection.js";
import { bookingStep2Headline, bookingStep2Label } from "../../../src/services/bookingSteps.js";
import { legacyLicenceFields, normalizeQualification } from "../_shared/rtoEngine.ts";
import { llServicesFor } from "../_shared/llServices.ts";
import { licenceRequirementsFromAddons } from "../_shared/webRecords.ts";

const L = (status, state = status === "none" ? null : "KA") => ({ status, state });

test("answers are incomplete until every chosen vehicle has a licence answer (and a state when it holds one)", () => {
  assert.equal(buildQualification({}), null);
  assert.equal(buildQualification({ service: "RTO_ONLY", vehicles: [], licences: {} }), null);
  assert.equal(qualificationComplete({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": { status: "ll" } } }), false, "a licence without its state (RTO journeys need it)");
  assert.equal(qualificationComplete({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": L("ll") } }), true);
  assert.equal(qualificationComplete({ service: "RTO_ONLY", vehicles: ["4W"], licences: { "4W": { status: "dl" } } }), false);
  // classes only: the issuing state is not asked, so an LL or DL without one is complete
  assert.equal(qualificationComplete({ service: "CLASSES_ONLY", licences: { "4W": { status: "ll" } } }), true);
  assert.equal(qualificationComplete({ service: "CLASSES_ONLY", licences: { "4W": { status: "dl" } } }), true);
  assert.deepEqual(buildQualification({ service: "CLASSES_ONLY", licences: { "4W": { status: "dl", state: "MH" } } }).licences["4W"], { status: "dl", state: null });
  assert.equal(qualificationComplete({ service: "RTO_ONLY", vehicles: ["2W", "4W"], licences: { "2W": L("none") } }), false);
});

test("vehicles: classes are always four-wheeler", () => {
  assert.deepEqual(effectiveVehicles("CLASSES_ONLY", ["2W"]), ["4W"]);
  assert.deepEqual(effectiveVehicles("CLASSES_AND_RTO", ["2W"]), ["2W", "4W"]);
  assert.deepEqual(effectiveVehicles("RTO_ONLY", ["4W", "2W"]), ["2W", "4W"]);
});

test("the browser's qualification is accepted by the server validator, and both derive the same legacy licence fields", () => {
  const forms = [
    { service: "CLASSES_ONLY", licences: { "4W": L("dl") } },
    { service: "CLASSES_ONLY", licences: { "4W": L("none") } },
    { service: "CLASSES_AND_RTO", vehicles: ["2W"], licences: { "4W": L("ll", "MH"), "2W": L("dl", "TN") } },
    { service: "RTO_ONLY", vehicles: ["2W", "4W"], licences: { "2W": L("ll"), "4W": L("none") } },
    { service: "RTO_ONLY", vehicles: ["2W"], licences: { "2W": L("none") } },
  ];
  for (const f of forms) {
    const q = buildQualification(f);
    const server = normalizeQualification(q);
    assert.equal(server.ok, true, JSON.stringify(q));
    assert.deepEqual(server.value, q, "the server keeps exactly what the browser built");
    assert.deepEqual(legacyFields(q), legacyLicenceFields(server.value));
  }
});

test("journey flags: only journeys with classes use slots; RTO only never does", () => {
  assert.equal(usesSlots({ service: SERVICES.CLASSES_ONLY }), true);
  assert.equal(usesSlots({ service: SERVICES.CLASSES_AND_RTO }), true);
  assert.equal(usesSlots({ service: SERVICES.RTO_ONLY }), false);
  assert.equal(includesClasses({ service: SERVICES.RTO_ONLY }), false);
  assert.equal(usesSlots({ has_a_DL: true }), true, "the old flow (no service chosen) is unchanged");
  assert.equal(usesSlots({ has_a_DL: false }), false);
});

test("no licence yet: no scheduling, the licence first; an LL or DL holder is scheduled", () => {
  const f = (service, status) => ({ service, licences: { "4W": { status, state: status === "none" ? null : "KA" } } });
  assert.equal(needsLicenceFirst(f(SERVICES.CLASSES_ONLY, "none")), true);
  assert.equal(usesSlots(f(SERVICES.CLASSES_ONLY, "none")), false);
  assert.equal(needsLicenceFirst(f(SERVICES.CLASSES_AND_RTO, "none")), true);
  assert.equal(usesSlots(f(SERVICES.CLASSES_AND_RTO, "none")), false);
  assert.equal(usesSlots(f(SERVICES.CLASSES_ONLY, "ll")), true);
  assert.equal(usesSlots(f(SERVICES.CLASSES_ONLY, "dl")), true);
  assert.equal(needsLicenceFirst(f(SERVICES.RTO_ONLY, "none")), false, "RTO only is not a classes journey");
  assert.equal(usesSlots(f(SERVICES.RTO_ONLY, "ll")), false);
});

test("a changed answer re-derives the case type and legacy fields", () => {
  assert.equal(derivedFormPatch({ service: "RTO_ONLY" }).caseType, "rto_only");
  const p = derivedFormPatch({ service: "CLASSES_AND_RTO", vehicles: ["4W"], licences: { "4W": L("dl") } });
  assert.deepEqual([p.caseType, p.has_a_DL], ["course_rto", true]);
});

test("step labels follow the journey", () => {
  assert.equal(bookingStep2Label({ service: "RTO_ONLY" }), "Licence help");
  assert.equal(bookingStep2Label({ service: "CLASSES_AND_RTO" }), "Course, schedule & RTO");
  assert.match(bookingStep2Headline({ service: "CLASSES_ONLY" }).title, /pick your course/i);
  assert.equal(bookingStep2Label(true), "Licence help & schedule", "old callers are unchanged");
});

test("LL -> DL pipeline board: purchased services tick the vehicle-specific boxes (2W LL, 2W DL, 4W LL, 4W DL)", () => {
  const two = llServicesFor(["rto_2w_ll"]);
  assert.deepEqual(two, ["rto_2w_ll", "ll", "ll_2w"]);
  const multi = llServicesFor(["rto_4w_ll_dl", "rto_2w_dl", "rto_dl_address_change"], [], { includeClasses: true });
  for (const k of ["ll", "dl", "ll_4w", "dl_4w", "dl_2w", "dl_address_change_other_state", "classes"]) assert.ok(multi.includes(k), k);
  assert.ok(!multi.includes("ll_2w"), "no 2W LL tick when only the 2W DL was bought");
  assert.deepEqual(llServicesFor(["rto_4w_dl"]).slice(1), ["dl", "dl_4w"]);
  assert.deepEqual(new Set(llServicesFor(["rto_4w_ll", "rto_4w_dl"])).has("ll_4w"), true);
  // existing ticks are kept and never reordered; nothing is duplicated
  assert.deepEqual(llServicesFor(["rto_4w_ll"], ["classes"]), ["classes", "rto_4w_ll", "ll", "ll_4w"]);
});

test("enrollment licence requirements for the new codes (what Sales' licence tab and the learner card read)", () => {
  assert.deepEqual(licenceRequirementsFromAddons(["rto_4w_ll"]), { vehicle_type: "four_wheeler", two_wheeler_requirement: "not_required", four_wheeler_requirement: "ll", rto_address_change_required: false });
  assert.equal(licenceRequirementsFromAddons(["rto_4w_ll", "rto_4w_dl"]).four_wheeler_requirement, "ll_and_dl");
  assert.equal(licenceRequirementsFromAddons(["rto_2w_ll"]).two_wheeler_requirement, "ll");
  const both = licenceRequirementsFromAddons(["rto_2w_ll_dl", "rto_4w_dl", "rto_dl_address_change"]);
  assert.deepEqual([both.vehicle_type, both.two_wheeler_requirement, both.four_wheeler_requirement, both.rto_address_change_required], [null, "ll_and_dl", "dl", true]);
});
