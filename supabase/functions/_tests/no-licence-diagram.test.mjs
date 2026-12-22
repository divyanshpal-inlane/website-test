// The "No licence" branch of the Full flow diagram, branch by branch (the tree is pure code, so it is checked directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { journeyStep, noLicenceReady } from "../../../src/utils/licenceJourney.js";
import { needsLocationDeposit } from "../../../src/utils/serviceSelection.js";
import { LL_SELF_ARRANGE_ENABLED } from "../../../src/config/journey.js";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const none = (two) => ({ licences: { "4W": { status: "none" } }, twoWheeler: two });

test("4W LL and 4W DL are untouched: straight to classes, never asked about a 2W licence", () => {
  assert.deepEqual(journeyStep({ licences: { "4W": { status: "ll" } } }), { step: "ready" });
  assert.deepEqual(journeyStep({ licences: { "4W": { status: "dl" } } }), { step: "ready" });
});

test("no 4W licence: 'Do you have 2W LL/DL?' comes first", () => {
  assert.equal(journeyStep(none({ has: null, sameState: null })).step, "two_wheeler");
});

test("no 2W licence and a Karnataka 2W licence both enter the licence-first path", () => {
  for (const two of [{ has: false, sameState: null }, { has: true, sameState: true }]) {
    assert.deepEqual(journeyStep(none(two)), { step: "ready" });
    assert.equal(noLicenceReady(none(two)), true);
  }
  assert.equal(noLicenceReady(none({ has: true, sameState: false })), false);
});

test("2W = YES: 'Same state?' is asked; YES goes to the RTO options, NO to the Sales callback (no address migration anywhere)", () => {
  assert.equal(journeyStep(none({ has: true, sameState: null })).step, "same_state");
  assert.deepEqual(journeyStep(none({ has: true, sameState: true })), { step: "ready" });
  assert.deepEqual(journeyStep(none({ has: true, sameState: false })), { step: "callback", callbackReason: "2w_other_state" });
  const page1 = read("src/components/booking/ServiceQualification.jsx");
  assert.doesNotMatch(page1, /migrat/i);
});

test("the callback path never mentions money, uses the shared callback form (no Cratio call in the browser)", () => {
  const card = read("src/components/booking/SalesCallbackCard.jsx");
  assert.doesNotMatch(card.replace(/\/\*[\s\S]*?\*\//g, ""), /₹|formatINR|payment|pay\b|price/i);
  assert.match(card, /<CallbackRequestButton/);
  assert.doesNotMatch(card, /fetch\s*\(|webhook/i);
  assert.match(read("supabase/functions/_shared/cratioAnchors.ts"), /CRATIO-ANCHOR SALES_CALLBACK/);
});

test("the RTO options show 4W LL+DL and 4W LL, with the courses, and NO scheduling interface", () => {
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /licenceFirst && !shortageOnly \?/);
  assert.match(page, /Licence first, lessons next/);
  assert.match(read("src/components/booking/LicenceServiceSection.jsx"), /BUNDLE_CODE[\s\S]*LL_CODE/);
});

test("polygon: outside = the 1,000 reservation (Cratio anchor for 'DP paid - LL/DL'); inside = full payment, then the LL -> DL pipeline and the parallel 'Closed Won' anchor", () => {
  const actions = read("supabase/functions/_shared/licenceActions.ts");
  assert.match(actions, /CRATIO-ANCHOR RTO_AND_CLASS_DP_PAID/);
  assert.match(actions, /CRATIO-ANCHOR RTO_AND_CLASS_FULL_PAYMENT/);
  assert.match(read("supabase/functions/_shared/cratioAnchors.ts"), /RTO_AND_CLASS_DP_PAID/);
});

test("changing from LL+DL to LL only keeps Reserve my place for the same uncovered pickup", () => {
  const form = { ...none({ has: true, sameState: true }), service: "CLASSES_AND_RTO", serviceable: false, inActivationZone: true };
  assert.equal(noLicenceReady(form), true);
  for (const code of ["rto_4w_ll_dl", "rto_4w_ll"]) {
    const selected = { ...form, rtoSelected: [code] };
    assert.equal(needsLocationDeposit(selected), true);
    assert.equal(needsLocationDeposit({ ...selected, serviceable: true }), false);
    assert.equal(needsLocationDeposit({ ...selected, inActivationZone: false }), false);
    assert.equal(needsLocationDeposit({ ...selected, service: "RTO_ONLY" }), false);
  }
  assert.equal(needsLocationDeposit({ ...form, service: "CLASSES_ONLY", licences: { "4W": { status: "ll" } } }), true);
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /const shortageOnly = needsLocationDeposit\(form\);/);
  assert.match(page, /const activeDpOffer = shortageOnly \? form\.dpOffer/);
  assert.match(page, /if \(activeDpOffer\) setDpOffer\(activeDpOffer\);/);
});

test("the licence popup still offers LL only and the separate 'I’ll get my own LL' callback", () => {
  assert.equal(LL_SELF_ARRANGE_ENABLED, true);
  const sec = read("src/components/booking/LicenceServiceSection.jsx");
  assert.doesNotMatch(sec, /Coming soon|comingSoon/);
  assert.match(sec, /testId: "licence-opt-ll"/);
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /if \(!LL_SELF_ARRANGE_ENABLED\) return;/);
  assert.match(page, /const ownLlCallback = LL_SELF_ARRANGE_ENABLED && licenceFirst && form\.arrangesOwnLL === true;/);
  assert.match(page, /reason="own_ll"/);
  assert.match(page, /ownLlCallback \|\|/, "Review & pay stays closed until the call");
});
