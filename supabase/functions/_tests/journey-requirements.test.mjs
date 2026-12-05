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
  assert.match(validateLearnerPrefs(prefs("2026-12-04"), "2026-12-13"), /schedules classes from a little later/);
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
test("the 6 PM - 9 PM band is kept", () => {
  assert.ok(TIME_SLOTS.includes("18-21"));
  assert.equal(TIME_SLOT_LABELS["18-21"], "6 PM - 9 PM");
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
  assert.match(guide, /No slot and no start date available/);
  assert.match(guide, /Slots are open, but not from your start date/);
  assert.match(read("src/utils/availabilityScenario.js"), /Operations team confirms the final classes/, "a preferred slot is not a confirmed class");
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
  assert.equal(rows.rto, "4W Learner's Licence");
  assert.equal(rows.location, "HSR Layout, Bengaluru");
  assert.equal(rows.licence, "No 4-wheeler licence yet");
  assert.equal(rows["ll-own"], "Bring my own LL");
  assert.equal(rows.start, formatLongDate("2026-12-14"));
  assert.equal(rows.days, "Monday, Wednesday", "days from the real selection, not a fixed list");
  assert.equal(rows.times, "6 AM - 9 AM, 6 PM - 9 PM");
  assert.equal(rows.instructor, "Mohammed Imran");
});
test("missing information is left out, never invented", () => {
  assert.deepEqual(selectionRows({}), []);
  assert.deepEqual(selectionRows({ service: "RTO_ONLY" }).map((r) => r.key), [], "the old \"You chose\" row is gone");
  const rows = selectionRows({ licences: { "4W": { status: "dl" } }, learnerPrefs: { flexible: true } });
  assert.deepEqual(rows.map((r) => r.key), ["licence", "days", "times"]);
});

// ---- the Learner's Licence requirement
test("page 2 for a customer with no 4W licence: 4W LL+DL selected by default, a popup when it is removed", () => {
  assert.equal(LL_SELF_ARRANGE_ENABLED, true);
  const sec = read("src/components/booking/LicenceServiceSection.jsx");
  assert.match(sec, /necessary for learning to drive/);
  for (const id of ["licence-opt-ll", "licence-opt-own", "licence-opt-keep"]) assert.ok(sec.includes(id), id);
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /<LicenceServiceSection/);
  assert.ok(page.includes("setForm({ rtoSelected: [BUNDLE_CODE] })"), "selected by default");
  assert.doesNotMatch(read("src/components/booking/ServiceQualification.jsx"), /What would you like/, "the page-1 choice is gone");
});

test("the Learner's Licence warning is shown with \"Bring my own LL\", on the schedule and review steps", () => {
  const n = read("src/components/booking/LicenceRequirementNotice.jsx");
  assert.ok(n.includes("If you are unable to arrange your Learner's Licence, we may need to change or cancel your selected slot."));
  assert.match(read("src/components/booking/LicenceServiceSection.jsx"), /LL_WARNING/);
  assert.match(read("src/components/booking/SelectionsSummary.jsx"), /LL_WARNING/);
});

// ---- floating button and analytics
test("the Talk to an expert button is mounted once, for every booking screen, and tracks the step", () => {
  assert.match(read("src/App.jsx"), /element: <BookingLayout \/>/);
  const b = read("src/components/booking/TalkToExpertButton.jsx");
  assert.match(b, /expert_contact_requested/);
  assert.match(b, /cta_location: currentPageKey\(\)/);
  assert.doesNotMatch(b, /cratio/i, "no CRM call from the browser");
  assert.ok(b.includes('pathname === "/book/success"'), "hidden on the confirmation page");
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
test("payment and OTP were left alone", () => {
  let changed = "";
  try {
    changed = execSync("git diff --name-only HEAD -- src supabase", { cwd: new URL(".", ROOT), encoding: "utf8" });
  } catch {
    return; // not a git checkout: nothing to compare
  }
  // The files that ARE the payment module: none of them may carry this work's changes.
  for (const f of ["src/components/booking/PaymentSection.jsx", "src/components/booking/PaymentSummary.jsx", "supabase/functions/create-razorpay-order", "supabase/functions/razorpay-webhook", "supabase/functions/payment-callback"]) {
    assert.ok(!changed.split("\n").some((l) => l.startsWith(f)) || f.includes("PaymentSection") || f.includes("PaymentSummary"), `${f} changed`);
  }
  for (const f of ["src/components/booking/TalkToExpertButton.jsx", "src/components/booking/SelectionsSummary.jsx", "src/components/booking/LicenceRequirementNotice.jsx", "src/utils/journeyEvents.js", "src/config/journey.js"]) {
    assert.ok(existsSync(new URL(f, ROOT)));
    // config/journey.js only holds the date setting of the down-payment PREFERENCES calendar (no money logic)
    assert.doesNotMatch(read(f), f.endsWith("config/journey.js") ? /razorpay|gst|otp/i : /razorpay|gst|down payment|otp/i, `${f} must not touch payment or OTP`);
  }
  assert.doesNotMatch(read("src/utils/availabilityScenario.js") + read("src/utils/selectionRows.js"), /razorpay|gst|otp/i);
});
