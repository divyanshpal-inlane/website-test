// Page 1's decision tree (src/utils/licenceJourney.js) against the flow in the diagram.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callbackAnswersFor, journeyStep, schedulesClasses, noLicenceReady, twoWheelerAnswerFor } from "../../../src/utils/licenceJourney.js";
import { buildQualification, needsLicenceFirst, qualificationComplete, usesSlots } from "../../../src/utils/serviceSelection.js";

const f = (status, two = {}, service = "CLASSES_ONLY") => ({ service, vehicles: ["4W"], licences: status ? { "4W": { status, state: null } } : {}, twoWheeler: { has: null, sameState: null, ...two } });

test("nothing answered: the first question is the 4W licence", () => {
  assert.deepEqual(journeyStep(f(null)), { step: "licence" });
  assert.deepEqual(journeyStep({}), { step: "licence" });
});

test("4W DL holder: not asked about 2W, straight to classes; no callback, no service choice", () => {
  // a DL holder is never asked about a 2W licence: ready at once, whatever a stale answer says
  assert.deepEqual(journeyStep(f("dl")), { step: "ready" });
  for (const has of [true, false]) assert.deepEqual(journeyStep(f("dl", { has })), { step: "ready" });
  assert.equal(schedulesClasses(f("dl", { has: false })), true);
});

test("4W LL holder: no extra question, straight to classes (never sold another LL)", () => {
  assert.deepEqual(journeyStep(f("ll")), { step: "ready" });
  assert.equal(schedulesClasses(f("ll")), true);
});

test("no 4W licence and NO 2W licence: Sales callback", () => {
  assert.deepEqual(journeyStep(f("none")), { step: "two_wheeler" });
  for (const service of [null, "CLASSES_AND_RTO"]) assert.deepEqual(journeyStep(f("none", { has: false }, service)), { step: "callback", callbackReason: "no_4w_no_2w" });
  assert.equal(noLicenceReady(f("none", { has: false }, null)), false);
  // the "same state" question is only for someone who HAS a 2W licence
  assert.notEqual(journeyStep(f("none", { has: false }, null)).step, "same_state");
  assert.ok(!("service" === journeyStep(f("none", { has: false }, null)).step), "the service choice step no longer exists");
});

test("no 4W licence, 2W LL/DL from ANOTHER state -> Sales callback", () => {
  assert.deepEqual(journeyStep(f("none", { has: true }, null)), { step: "same_state" });
  assert.equal(noLicenceReady(f("none", { has: true }, null)), false, "not before 'same state?' is answered");
  assert.deepEqual(journeyStep(f("none", { has: true, sameState: false }, null)), { step: "callback", callbackReason: "2w_other_state" });
  assert.equal(noLicenceReady(f("none", { has: true, sameState: false }, null)), false, "nothing to continue with after a callback");
  assert.deepEqual(journeyStep(f("none", { has: true, sameState: false }, "RTO_ONLY")), { step: "callback", callbackReason: "2w_other_state" }, "a stale service does not hide the callback");
});

test("no callback in any other case", () => {
  const callbacks = [];
  for (const status of [null, "dl", "ll", "none"]) for (const has of [null, true, false]) for (const sameState of [null, true, false]) for (const service of [null, "CLASSES_ONLY", "CLASSES_AND_RTO", "RTO_ONLY"]) {
    if (journeyStep(f(status, { has, sameState }, service)).step === "callback") callbacks.push([status, has, sameState]);
  }
  assert.deepEqual([...new Set(callbacks.map((c) => c.join()))], ["none,true,false", "none,false,", "none,false,true", "none,false,false"]);
});

test("no 4W licence, 2W from the same state: ready, no choice to make", () => {
  assert.deepEqual(journeyStep(f("none", { has: true, sameState: true }, null)), { step: "ready" });
  assert.equal(noLicenceReady(f("none", { has: true, sameState: true }, null)), true);
});

test("a customer with no 4W licence is a course + licence-service customer (never scheduled now); RTO Only still maps to the server", () => {
  const rtoClass = f("none", { has: true, sameState: true }, "CLASSES_AND_RTO");
  assert.equal(qualificationComplete(rtoClass), true);
  assert.equal(needsLicenceFirst(rtoClass), true, "licence first, classes later");
  assert.equal(usesSlots(rtoClass), false, "no slot selection");
  assert.equal(schedulesClasses(rtoClass), false);
  const q = buildQualification(rtoClass);
  assert.deepEqual([q.service, q.vehicles], ["CLASSES_AND_RTO", ["4W"]], "only the 4W services are offered, never 2W ones");
  const rtoOnly = f("none", { has: true, sameState: true }, "RTO_ONLY");
  assert.equal(qualificationComplete(rtoOnly), true);
  assert.equal(usesSlots(rtoOnly), false);
  assert.deepEqual(buildQualification(rtoOnly).vehicles, ["4W"]);
});

test("the 2W answer sent to the server is separate from the 4W licence and only the asked part", () => {
  assert.equal(twoWheelerAnswerFor(f("ll")), null, "an LL holder is not asked");
  // nobody with a 4W licence sends a 2W answer (it is not asked)
  assert.equal(twoWheelerAnswerFor(f("dl", { has: false })), null);
  assert.equal(twoWheelerAnswerFor(f("dl", { has: true })), null);
  assert.equal(twoWheelerAnswerFor(f("ll", { has: true })), null);
  assert.deepEqual(twoWheelerAnswerFor(f("none", { has: true, sameState: true }, "RTO_ONLY")), { has: true, sameState: true });
  assert.deepEqual(twoWheelerAnswerFor(f("none", { has: false, sameState: true }, null)), { has: false, sameState: null });
});

test("the callback request carries exactly the answers that lead to it", () => {
  assert.deepEqual(callbackAnswersFor(f("none", { has: true, sameState: false })), { licence4W: "none", has2W: true, sameState: false });
  assert.deepEqual(callbackAnswersFor(f("none", { has: false })), { licence4W: "none", has2W: false, sameState: null });
});

test("\"Bring my own LL\" goes to the server as part of the qualification, only where it applies", () => {
  const base = f("none", { has: false }, "CLASSES_AND_RTO");
  assert.equal(buildQualification(base).ownLicence, undefined);
  assert.equal(buildQualification({ ...base, arrangesOwnLL: true }).ownLicence, true);
  assert.equal(buildQualification({ ...f("ll", {}, "CLASSES_ONLY"), arrangesOwnLL: true }).ownLicence, undefined, "an LL holder never");
  assert.equal(buildQualification({ ...f("dl", {}, "CLASSES_ONLY"), arrangesOwnLL: true }).ownLicence, undefined, "a DL holder never");
  assert.equal(buildQualification({ ...f("none", { has: false }, "RTO_ONLY"), arrangesOwnLL: true }).ownLicence, undefined, "RTO only never");
});
