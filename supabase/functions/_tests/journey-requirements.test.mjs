// The website-journey requirements that can be checked without a browser: the ten-day window, the time-preference
// auto-apply, the three availability scenarios, what the review/thank-you pages show, the instructor-name switch, and
// the guards that payment and OTP were left alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

import { LL_SELF_ARRANGE_ENABLED, OPERATIONAL_WINDOW_DAYS, SHOW_INSTRUCTOR_NAMES, earliestStartISO, visibleInstructorName } from "../../../src/config/journey.js";
import { changeSelection, validateLearnerPrefs } from "../../../src/utils/learnerPreferences.js";
import { slotKey, TIME_SLOTS, TIME_SLOT_LABELS } from "../../../src/utils/priorityHoldPreferences.js";
import { availabilityScenario, SCENARIOS } from "../../../src/utils/availabilityScenario.js";
import { selectionRows } from "../../../src/utils/selectionRows.js";
import { formatLongDate } from "../../../src/utils/formatDate.js";

const ROOT = new URL("../../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const NOON_IST = new Date("2026-12-03T06:30:00Z"); // 12:00 in India

// ---- ten-day operational window
test("the operational window is ten days by default, and one setting", () => {
  assert.equal(OPERATIONAL_WINDOW_DAYS, 10);
  assert.equal(earliestStartISO(NOON_IST), "2026-12-13");
  assert.equal(earliestStartISO(NOON_IST, 3), "2026-12-06", "configurable: the window is a parameter, not a constant in the pages");
  assert.equal(earliestStartISO(NOON_IST, 0), "2026-12-03");
});

test("dates inside the window are refused, the first date after it is accepted", () => {
  const prefs = (startDate) => ({ startDate, flexible: true, selection: [] });
  assert.match(validateLearnerPrefs(prefs("2026-12-04"), "2026-12-13"), /schedule lessons from a little later/);
  assert.match(validateLearnerPrefs(prefs("2026-12-12"), "2026-12-13"), /little later/);
  assert.equal(validateLearnerPrefs(prefs("2026-12-13"), "2026-12-13"), "");
  assert.equal(validateLearnerPrefs(prefs("2026-12-20"), "2026-12-13"), "");
});

test("the pages read the window from the config, never a number of their own", () => {
  for (const f of ["src/components/booking/LearnerOnboardingPreferences.jsx", "src/components/booking/DpDialog.jsx", "src/utils/learnerPreferences.js"]) {
    assert.match(read(f), /earliestStartISO/, f);
  }
  assert.doesNotMatch(read("src/components/booking/LearnerOnboardingPreferences.jsx"), /tomorrowISO\(/);
});

test("the calendar draws only selectable dates and has a next-month control", () => {
  const cal = read("src/components/booking/MiniCalendar.jsx");
  assert.match(cal, /calendar-next-month/);
  assert.match(cal, /iso === null \|\| !selectable\(iso\)/, "unselectable dates are not drawn as buttons");
  assert.match(cal, /No dates available this month/);
});

// ---- time slots
test("the 6–9 PM band is kept", () => {
  assert.ok(TIME_SLOTS.includes("18-21"));
  assert.equal(TIME_SLOT_LABELS["18-21"], "6–9 PM");
});

// ---- same time on every day
test("a time picked on any day is picked on all seven days", () => {
  let sel = changeSelection(new Set(), 3, "9-12", true);
  for (let d = 0; d < 7; d++) assert.ok(sel.has(slotKey(d, "9-12")), `day ${d}`);
  assert.equal(sel.size, 7, "only that time, nothing else");
  sel = changeSelection(sel, 5, "18-21", true);
  for (let d = 0; d < 7; d++) {
    assert.ok(sel.has(slotKey(d, "9-12")) && sel.has(slotKey(d, "18-21")), `day ${d}`);
  }
  // tapping a selected time on any day clears it from every day; the other time stays
  sel = changeSelection(sel, 0, "9-12", true);
  for (let d = 0; d < 7; d++) assert.ok(!sel.has(slotKey(d, "9-12")) && sel.has(slotKey(d, "18-21")), `day ${d}`);
});

test("a time that is only on some days becomes all days on the next tap, then clears", () => {
  let sel = changeSelection(new Set(), 1, "6-9", false); // one cell only (option off)
  sel = changeSelection(sel, 4, "6-9", true); // option on, cell not yet selected: fill every day
  assert.equal([...sel].filter((k) => k.endsWith("6-9")).length, 7);
  const partial = new Set([slotKey(1, "6-9"), slotKey(2, "6-9")]);
  const filled = changeSelection(partial, 1, "6-9", true); // tapping a selected cell of a partial time
  assert.equal(filled.size, 0, "a selected cell clears the time everywhere");
});

test("with the option off it is a plain toggle", () => {
  let sel = changeSelection(new Set(), 1, "6-9", false);
  sel = changeSelection(sel, 3, "6-9", false);
  sel = changeSelection(sel, 3, "18-21", false);
  assert.deepEqual([...sel].sort(), [slotKey(1, "6-9"), slotKey(3, "18-21"), slotKey(3, "6-9")].sort());
});

// ---- the three availability scenarios
test("three availability scenarios", () => {
  assert.equal(availabilityScenario({ planOk: true }), SCENARIOS.AVAILABLE);
  assert.equal(availabilityScenario({ planOk: false, failureCode: "no_availability" }), SCENARIOS.NONE);
  assert.equal(availabilityScenario({ planOk: false, failureCode: "insufficient_slots" }), SCENARIOS.SLOTS_NO_DATE);
  assert.equal(availabilityScenario({ planOk: false, failureCode: "slots_timeout" }), null, "a timeout is not an availability answer");
  const guide = read("src/services/bookingErrorGuide.js");
  assert.match(guide, /Those times are fully booked/);
  assert.match(guide, /We can start you a little later/);
  assert.match(read("src/components/booking/CoursePlanList.jsx"), /We.ll confirm the final schedule with you after booking/, "a proposed schedule is not a confirmed one");
});

// ---- instructor names are visible in testing and can be switched off
test("instructor names are shown by default, through one switch", () => {
  assert.equal(SHOW_INSTRUCTOR_NAMES, true);
  assert.equal(visibleInstructorName("Mohammed Imran"), "Mohammed Imran");
  assert.equal(visibleInstructorName(undefined), "");
  for (const f of ["CoursePlanList", "ScheduleReview", "SlotSelector"]) {
    assert.match(read(`src/components/booking/${f}.jsx`), /visibleInstructorName/, f);
    assert.doesNotMatch(read(`src/components/booking/${f}.jsx`), /\{(l|s|c|slot)\.instructorName && \(/, `${f} must not show a name directly`);
  }
  assert.match(read("src/config/journey.js"), /VITE_SHOW_INSTRUCTOR_NAMES/);
});

// ---- the review page reads the real selections
const FORM = {
  service: "CLASSES_AND_RTO",
  courseName: "Mini Course - Flyover",
  locationName: "HSR Layout, Bengaluru",
  licences: { "4W": { status: "none" } },
  twoWheeler: { has: true, sameState: true },
  arrangesOwnLL: true,
  learnerPrefs: { startDate: "2026-12-14", flexible: false, selection: [slotKey(1, "6-9"), slotKey(3, "6-9"), slotKey(1, "18-21"), slotKey(3, "18-21")] },
  planPreview: { lessons: [{ instructorName: "Mohammed Imran" }, { instructorName: "Mohammed Imran" }] },
};
test("the summary shows exactly what was chosen", () => {
  const rows = Object.fromEntries(selectionRows(FORM, { rtoNames: ["4W Learner's Licence"] }).map((r) => [r.key, r.value]));
  assert.equal(rows.course, "Mini Course - Flyover");
  assert.equal(rows.rto, "4W Learner's Licence", "bring-my-own-LL is coming soon: a saved choice of it is ignored and the licence help shows");
  assert.equal(rows.location, "HSR Layout, Bengaluru");
  assert.equal(rows.licence, "Not yet");
  assert.equal(rows["ll-own"], undefined, "bring-my-own-LL is coming soon");
  const withHelp = Object.fromEntries(selectionRows({ ...FORM, arrangesOwnLL: false }, { rtoNames: ["Learner's + driving licence"] }).map((r) => [r.key, r.value]));
  assert.equal(withHelp.rto, "Learner's + driving licence");
  assert.equal(rows.start, formatLongDate("2026-12-14"));
  assert.equal(rows.days, "Monday, Wednesday", "days from the real selection, not a fixed list");
  assert.equal(rows.times, "6–9 AM, 6–9 PM");
  assert.equal(rows.instructor, "Mohammed Imran");
});
test("review shows the selected Indiranagar pickup, not the Hoodi instructor coverage label", () => {
  const selected = "Indiranagar, Bengaluru, Karnataka, India";
  const pickup = selectionRows({ ...FORM, areaName: "hoodi", locationName: selected }).find(row => row.key === "location");
  assert.deepEqual(pickup, { key: "location", label: "Pickup", value: selected });
  assert.equal(selectionRows({ areaName: "hoodi", locationName: "Current location (GPS)" }).some(row => row.key === "location"), false);
  const locationSelector = read("src/components/booking/BookingLocationSelector.jsx");
  assert.match(locationSelector, /locationName: locationName \|\| null,/);
  assert.doesNotMatch(locationSelector, /locationName: locationName \|\| textOnly\(result\.area/);
  const details = read("src/components/booking/CustomerDetails.jsx");
  assert.match(details, /Pickup location:/);
  assert.doesNotMatch(details, /\bareaName\b/, "customer details must not receive the coverage label");
  assert.match(read("src/pages/booking/ReviewPaymentPage.jsx"), /locationName=\{displayLocation\(form\)\}/);
});

test("missing information is left out, never invented", () => {
  assert.deepEqual(selectionRows({}), []);
  assert.deepEqual(selectionRows({ service: "RTO_ONLY" }).map((r) => r.key), [], "the old \"You chose\" row is gone");
  const rows = selectionRows({ licences: { "4W": { status: "dl" } }, learnerPrefs: { flexible: true } });
  assert.deepEqual(rows.map((r) => r.key), ["licence", "days", "times"]);
});

// ---- the Learner's Licence requirement
test("page 2 for a customer with no 4W licence: 4W LL+DL selected by default, a popup when it is removed", () => {
  assert.equal(LL_SELF_ARRANGE_ENABLED, false, "bring-my-own-LL is coming soon (built last)");
  const sec = read("src/components/booking/LicenceServiceSection.jsx");
  assert.match(sec, /How do you want to handle your licence\?/);
  for (const id of ["licence-opt-bundle", "licence-opt-ll", "licence-opt-own", "licence-save"]) assert.ok(sec.includes(id), id);
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /<LicenceServiceSection/);
  assert.ok(page.includes("setForm({ rtoSelected: [BUNDLE_CODE] })"), "selected by default");
  assert.doesNotMatch(read("src/components/booking/ServiceQualification.jsx"), /What would you like/, "the page-1 choice is gone");
});

test("\"Bring my own LL\" no longer warns about changing or cancelling a selected slot (no slot is selected on that path)", () => {
  assert.doesNotMatch(read("src/components/booking/LicenceServiceSection.jsx"), /LL_WARNING|change or cancel/);
  assert.doesNotMatch(read("src/components/booking/SelectionsSummary.jsx"), /LL_WARNING|change or cancel/);
});

// ---- floating button and analytics
test("the Talk to an expert button is mounted once, for every booking screen, and saves a callback before redirecting", () => {
  assert.match(read("src/App.jsx"), /element: <BookingLayout \/>/);
  const b = read("src/components/booking/TalkToExpertButton.jsx");
  assert.match(b, /<CallbackRequestButton origin="expert"/);
  assert.match(read("src/components/booking/CallbackRequestButton.jsx"), /await requestSalesCallback\(\{ reason, answers, origin, bookingContext:/);
  assert.doesNotMatch(b, /cratio/i, "no CRM call from the browser");
  assert.ok(b.includes('["/book/success", "/book/callback-thanks"'), "hidden on the confirmation page");
});
test("journey events exist on both sides of the wire", () => {
  const client = read("src/utils/funnelTracking.js");
  const server = read("supabase/functions/_shared/funnelTaxonomy.ts");
  for (const name of ["start_date_selected", "time_preference_changed", "journey_back_clicked", "journey_exited"]) {
    assert.ok(client.includes(`"${name}"`), `client ${name}`);
    assert.ok(server.includes(`"${name}"`), `server ${name}`);
  }
  assert.match(read("src/components/booking/BookingChrome.jsx"), /pagehide/);
});

// ---- what was NOT to be touched
test("journey presentation helpers stay independent of payment and OTP", () => {
  for (const f of ["src/components/booking/TalkToExpertButton.jsx", "src/components/booking/SelectionsSummary.jsx", "src/components/booking/LicenceRequirementNotice.jsx", "src/utils/journeyEvents.js", "src/config/journey.js"]) {
    assert.ok(existsSync(new URL(f, ROOT)));
    // config/journey.js only holds the date setting of the down-payment PREFERENCES calendar (no money logic)
    assert.doesNotMatch(read(f), f.endsWith("config/journey.js") ? /razorpay|gst|otp/i : /razorpay|gst|down payment|otp/i, `${f} must not touch payment or OTP`);
  }
  assert.doesNotMatch(read("src/utils/availabilityScenario.js") + read("src/utils/selectionRows.js"), /razorpay|gst|otp/i);
});
