// Gaps found while answering Marketing's content questions (2026-12-07): each one is fixed here and pinned by a test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { formatClock12, formatLongDate } from "../../../src/utils/formatDate.js";
import { holdSentence } from "../../../src/utils/holdSentence.js";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("one date style everywhere: \"Mon, 14 Dec\", with the year only when it is not this year", () => {
  const now = new Date("2026-12-07T05:00:00Z");
  assert.equal(formatLongDate("2026-12-14", now), "Mon, 14 Dec");
  assert.equal(formatLongDate("2026-12-08", now), "Tue, 8 Dec");
  assert.equal(formatLongDate("2027-01-04", now), "Mon, 4 Jan 2027");
  assert.equal(formatLongDate("", now), "");
  assert.equal(formatLongDate("14/12/2026", now), "");
});

test("one time style everywhere: 12-hour, \"6:00 PM\"", () => {
  assert.equal(formatClock12("18:00"), "6:00 PM");
  assert.equal(formatClock12("18:00:00"), "6:00 PM");
  assert.equal(formatClock12("07:30:00"), "7:30 AM");
  assert.equal(formatClock12("00:15"), "12:15 AM");
  assert.equal(formatClock12("12:00"), "12:00 PM");
  assert.equal(formatClock12("garbage"), "garbage");
  assert.equal(formatClock12(null), "");
});

test("the schedule lists show 12-hour times", () => {
  for (const f of ["src/components/booking/CoursePlanList.jsx", "src/components/booking/ScheduleReview.jsx"]) {
    const src = read(f);
    assert.match(src, /formatClock12\(l\.start_time\)/, f);
    assert.doesNotMatch(src, /\{l\.start_time\} /, `${f}: no raw 24-hour time`);
  }
});

test("screen 41 states the real hold length, never a typed-in number", () => {
  assert.equal(holdSentence(15), "they're held for only 15 minutes");
  assert.equal(holdSentence(undefined), "they're held for only a short time");
  assert.equal(holdSentence(0), "they're held for only a short time");
  const page = read("src/pages/booking/BookingErrorPage.jsx");
  assert.doesNotMatch(page, /\b30\b/, "the old \"30 minutes\" is gone");
  assert.match(page, /holdSentence\(holdMinutes\)/);
});

test("the 50/50 sentence appears only when 50/50 is on", () => {
  const src = read("src/components/booking/PaymentSection.jsx");
  assert.match(src, /modes\.includes\("first_half"\)\s*\?\s*"You can pay the full amount now, or 50% today and the rest later\."/);
});

test("\"Your selections\" lists only what is charged (not a service that is included in another)", () => {
  assert.match(read("src/pages/booking/ReviewPaymentPage.jsx"), /rtoNames=\{\(quote\?\.lines \|\| \[\]\)\.filter\(\(l\) => !l\.includedIn && Number\(l\.price\) > 0\)/);
});

test("the order summary no longer tags a service \"Optional\"", () => {
  assert.doesNotMatch(read("src/components/booking/PaymentSummary.jsx"), /"Optional"/);
});

test("day names are short on every screen size, and \"licence\" is spelled one way", () => {
  const prefs = read("src/components/booking/LearnerOnboardingPreferences.jsx");
  assert.match(prefs, /\{day\.slice\(0, 3\)\}/);
  assert.doesNotMatch(prefs, /hidden sm:inline">\{day\}/);
  assert.doesNotMatch(read("src/components/booking/ServiceQualification.jsx"), /label: "No license"/);
});

test("a message we have a guide for is not repeated under it", () => {
  assert.match(read("src/components/booking/BookingErrorNotice.jsx"), /showRaw = Boolean\(!guide &&/);
});

test("the booking pages are kept out of search results; the home pop-up photo is a light file", () => {
  assert.match(read("src/components/booking/BookingChrome.jsx"), /<meta name="robots" content="noindex, nofollow" \/>/);
  const popup = read("src/components/SignupPopup.jsx");
  assert.match(popup, /src="\/popup_image\.webp"/);
  const bytes = readFileSync(new URL("../../../public/popup_image.webp", import.meta.url)).length;
  assert.ok(bytes < 150 * 1024, `popup photo is ${Math.round(bytes / 1024)} KB`);
});

test("the menu names match the header (\"Learn To Drive\", \"Buy & Sell Car\")", () => {
  const nav = read("src/components/Navbar.jsx");
  assert.match(nav, /Learn To Drive\{" "\}/);
  assert.match(nav, /Buy & Sell Car\{" "\}/);
  assert.doesNotMatch(nav, /Buy and Sell\{" "\}/);
});
