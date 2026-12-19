// The instructor-name switch (app_settings.ui_flags), the removed "next month" wording, and the no-slot -> down payment hand-off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { customerNotice, loadUiFlags, nameIfShown, readUiFlags } from "../_shared/uiFlags.ts";
import { describeStageNotice } from "../_shared/classSchedulerAdapter.ts";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("flags: names are shown by default; only an explicit false hides them", () => {
  assert.equal(readUiFlags(null).showInstructorNames, true);
  assert.equal(readUiFlags({}).showInstructorNames, true);
  assert.equal(readUiFlags({ show_instructor_names: true }).showInstructorNames, true);
  assert.equal(readUiFlags({ show_instructor_names: false }).showInstructorNames, false);
  for (const junk of ["false", 0, null, "no"]) assert.equal(readUiFlags({ show_instructor_names: junk }).showInstructorNames, true, `only the boolean false: ${junk}`);
});

test("nameIfShown: the one place that decides whether a name is sent", () => {
  assert.equal(nameIfShown({ showInstructorNames: true }, "Suraj K"), "Suraj K");
  assert.equal(nameIfShown({ showInstructorNames: false }, "Suraj K"), null);
  assert.equal(nameIfShown({ showInstructorNames: true }, undefined), null);
});

test("loadUiFlags reads the row, defaults when it is missing, and FAILS CLOSED (hides) when the table cannot be read", async () => {
  const db = (result) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }) });
  assert.equal((await loadUiFlags(db({ data: { value: { show_instructor_names: false } }, error: null }))).showInstructorNames, false);
  assert.equal((await loadUiFlags(db({ data: { value: { show_instructor_names: true } }, error: null }))).showInstructorNames, true);
  assert.equal((await loadUiFlags(db({ data: null, error: null }))).showInstructorNames, true, "no row yet: the testing default");
  assert.equal((await loadUiFlags(db({ data: null, error: { message: "down" } }))).showInstructorNames, false);
  assert.equal((await loadUiFlags({ from() { throw new Error("boom"); } })).showInstructorNames, false);
});

test("every customer-facing place that sends an instructor name goes through the switch", () => {
  assert.match(read("supabase/functions/get-booking-slots/index.ts"), /nameIfShown\(uiFlags, nameById/);
  assert.match(read("supabase/functions/create-booking/index.ts"), /nameIfShown\(uiFlags,/);
  const change = read("supabase/functions/change-booking-slot/index.ts");
  assert.equal((change.match(/nameIfShown\(uiFlags, instructor\.name\)/g) || []).length, 2, "candidate slots and the held slots");
  assert.doesNotMatch(change, /instructorName: instructor\.name \?\? null/, "no raw name left");
});

test("the notices about the next / second month are no longer shown; the rest are", () => {
  const text = describeStageNotice("within-2-months", 0, 1, 10);
  assert.match(text, /second month/, "the scheduler still produces it (the algorithm is unchanged)");
  assert.equal(customerNotice("within-2-months", text), null);
  assert.equal(customerNotice("ext-strict", describeStageNotice("ext-strict", 0, 2, 10)), null);
  assert.equal(customerNotice("ext-breach", describeStageNotice("ext-breach", 2, 1, 10)), null);
  const outside = describeStageNotice("cur-breach", 2, 0, 10);
  assert.equal(customerNotice("cur-breach", outside), outside, "classes outside the preferred times is still said");
  assert.equal(customerNotice("cur-strict", null), null);
  assert.match(read("supabase/functions/get-booking-slots/index.ts"), /customerNotice\(\s*outcome\.plan\.stage/);
});

test("the page has no 'Next month' tag on a lesson", () => {
  const list = read("src/components/booking/CoursePlanList.jsx");
  assert.doesNotMatch(list, /Next month/);
  assert.doesNotMatch(list, /monthOffset/);
});

test("no slot can be formed + a down payment is offered: the customer is taken to it, and a note stays if they close it", () => {
  const page = read("src/pages/booking/SchedulePage.jsx");
  const branch = page.slice(page.indexOf("if (data.dp && data.plan && data.plan.ok === false)"));
  assert.match(branch.slice(0, 700), /setShortfallDp\(data\.dp\);\s*setDpOffer\(data\.dp\);/, "the down payment popup opens by itself");
  assert.match(page, /data-testid="shortfall-note"/);
  assert.match(page, /data-testid="shortfall-continue"/);
});

test("the page also drops any scheduler note that talks about the next / following / second month", async () => {
  const { customerSafeNotice } = await import("../../../src/utils/availabilityScenario.js");
  const second = "We couldn't fit all 10 classes within a month of your start date in the days and times you chose, so your course runs into the second month (1 class falls then).";
  assert.equal(customerSafeNotice(second), null);
  assert.equal(customerSafeNotice("To keep all your classes in your preferred times, 2 classes fall in the following month."), null);
  assert.equal(customerSafeNotice("Some classes are in the next month."), null);
  const outside = "We couldn't fit all 10 classes in your preferred times, so 2 classes are outside them.";
  assert.equal(customerSafeNotice(outside), outside, "the other notice is kept");
  assert.equal(customerSafeNotice(""), null);
  assert.equal(customerSafeNotice(undefined), null);
});

test("home page hands off the location so the activation-zone check runs after signup", () => {
  const home = read("src/components/booking/HomepageLocationSearch.jsx");
  assert.doesNotMatch(home, /checkLocationServiceability|\/book\/not-in-area/);
  assert.match(home, /latitude: point\.lat,[\s\S]*navigate\("\/book"\)/);
  const entry = read("src/pages/booking/BookingFlowPage.jsx");
  assert.match(entry, /!needsEntry && <BookingLocationSelector/);
});

test("'Change': one closed dropdown per date, opened independently", () => {
  const list = read("src/components/booking/CoursePlanList.jsx");
  assert.match(list, /useState\(\(\) => new Set\(\)\)/, "every date starts closed");
  assert.match(list, /aria-expanded=\{isOpen\}/);
  assert.match(list, /aria-controls=\{panelId\}/);
  assert.match(list, /<CandidateDates key=\{editingLesson\}/, "a new lesson being changed starts closed again");
  assert.doesNotMatch(list, /candidateDates\.map\(\(d\) =>/, "the old always-open list is gone");
});

test("down payment preferences start 10 days out (configurable); the order summary lists only what is charged; the rails clear the progress bar", async () => {
  const { DP_EARLIEST_START_DAYS, earliestStartISO } = await import("../../../src/config/journey.js");
  assert.equal(DP_EARLIEST_START_DAYS, 10);
  assert.equal(earliestStartISO(new Date("2026-12-04T06:30:00Z"), DP_EARLIEST_START_DAYS), "2026-12-14");
  assert.match(read("src/components/booking/DpDialog.jsx"), /earliestStartISO\(new Date\(\), DP_EARLIEST_START_DAYS\)/);
  assert.match(read("src/components/booking/PaymentSummary.jsx"), /if \(l\.includedIn \|\| !\(Number\(l\.price\) > 0\)\) continue;/);
  assert.match(read("src/pages/booking/SchedulePage.jsx"), /lg:sticky lg:top-24/);
  assert.match(read("src/components/booking/PaymentSection.jsx"), /lg:sticky lg:top-24/);
});

test("outside-zone bounce: no unchecked point is left behind for /book to re-check", () => {
  const page = read("src/pages/booking/NotInActivationZonePage.jsx");
  assert.match(page, /setForm\(\{ latitude: null, longitude: null, areaId: null, areaName: null, serviceable: false, inActivationZone: false, dpOffer: null \}\);\s*navigate\("\/book"\)/);
});

test("website consent uses separate unchecked boxes and links the existing policy routes", () => {
  const consent = read("src/components/booking/LegalConsent.jsx");
  assert.match(consent, /key: "terms".*path: "\/terms-and-conditions"/);
  assert.match(consent, /key: "privacy".*path: "\/privacy-policy"/);
  assert.match(consent, /checked=\{choices\[key\]\}/);
  assert.match(consent, /onChange\(key, e.target.checked\)/);
  assert.match(consent, /<Link to=\{path\} target="_blank"/);
  for (const path of ["src/components/booking/FunnelEntryGate.jsx", "src/pages/Signup.jsx", "src/components/booking/PaymentSection.jsx"]) {
    const form = read(path);
    assert.match(form, /useState\(\{ terms: false, privacy: false \}\)/);
    assert.match(form, /<LegalConsent/);
  }
  assert.match(read("src/App.jsx"), /path: "\/terms-and-conditions",\s*element: <TermsAndConditions \/>/);
  assert.match(read("src/App.jsx"), /path: "\/privacy-policy",\s*element: <PrivacyPolicy \/>/);
});

test("policy cross-links and footer policy links respect the GitHub Pages base path", () => {
  const terms = read("src/pages/TermsAndConditions.jsx");
  const refund = read("src/pages/RefundPolicy.jsx");
  const footer = read("src/components/Footer.jsx");
  const buyerFaqs = read("src/components/FAQ/BuyerFAQs.jsx");
  for (const page of [terms, refund]) {
    assert.match(page, /import \{ Link \} from "react-router-dom"/);
  }
  assert.match(terms, /<Link\s+to="\/payment-policy"/);
  assert.match(terms, /<Link\s+to="\/refund-policy"/);
  assert.match(terms, /<Link\s+to="\/privacy-policy"/);
  assert.equal(terms.match(/<Link\s+to="\/rescheduling-policy"/g)?.length, 2);
  assert.match(refund, /<Link\s+to="\/terms-and-conditions"/);
  assert.match(footer, /const paymentHref = useHref\("\/payment-policy"\)/);
  assert.match(footer, /text: "Payment Policy", href: paymentHref/);
  for (const view of [terms, refund, footer, buyerFaqs]) {
    assert.doesNotMatch(view, /\bhref\s*[=:]\s*["']\/(?:terms-and-conditions|privacy-policy|payment-policy|refund-policy|rescheduling-policy|disclaimer)["']/);
  }
});
