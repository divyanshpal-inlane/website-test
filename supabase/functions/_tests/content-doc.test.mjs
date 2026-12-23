// Marketing's content document ("Customer Web Funnel: Screen-by-Screen Content"): the formats, names and rules it sets, checked in code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { LANE_APP_URL, LANE_DOCUMENT_UPLOAD_URL } from "../../../src/config/journey.js";
import { formatPhone } from "../../../src/utils/formatPhone.js";
import { cityAndArea } from "../../../src/utils/placeParts.js";
import { CALLBACK_TIMES, callbackTimePhrase } from "../../../src/utils/callbackTimes.js";
import { decorateCourses, decorateQuote, displayCourseName, orderModules } from "../../../src/utils/courseDisplay.js";
import { cleanPhone, phoneError, validateEntry } from "../../../src/utils/entryValidation.js";
import { buildDraft, decide, buildNote, readSyncSettings } from "../_shared/leadDraft.ts";
import { buildLeadFromRules } from "../_shared/leadMapping.ts";
import { CALLBACK_TIMES as SERVER_TIMES } from "../_shared/callbackTimes.ts";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("phone numbers read '90000 00720' (a +91 / 91 / 0 prefix is dropped; anything else is left alone)", () => {
  assert.equal(formatPhone("9000000720"), "90000 00720");
  assert.equal(formatPhone("+91 90000 00720"), "90000 00720");
  assert.equal(formatPhone("09000000720"), "90000 00720");
  assert.equal(formatPhone("123"), "123");
  assert.equal(formatPhone(undefined), "");
});

test("sign-up errors: the document's messages, and a number starting 0-5 gets its own", () => {
  assert.equal(validateEntry({ name: "", phone: "9000000720" }).name, "Please enter your name");
  assert.equal(validateEntry({ name: "Asha", phone: "" }).phone, "Enter a valid 10-digit mobile number");
  assert.equal(validateEntry({ name: "Asha", phone: "12345" }).phone, "Enter a valid 10-digit mobile number");
  assert.equal(validateEntry({ name: "Asha", phone: "0123456789" }).phone, "That doesn't look like an Indian mobile number");
  assert.equal(phoneError("5123456789"), "That doesn't look like an Indian mobile number");
  assert.equal(cleanPhone("90000 00720"), "9000000720");
  assert.deepEqual(validateEntry({ name: "Asha", phone: "9000000720" }), {});
});

test("call-back windows: the document's labels, one list on the website and the server, and the 'Done' phrase", () => {
  assert.deepEqual(CALLBACK_TIMES.map((t) => t.label), ["Morning (9 AM–12 PM)", "Afternoon (12–4 PM)", "Evening (4–8 PM)", "Any time"]);
  assert.deepEqual(SERVER_TIMES.map((t) => [t.key, t.label]), CALLBACK_TIMES.map((t) => [t.key, t.label]));
  assert.equal(callbackTimePhrase("evening"), "in the evening (4–8 PM)");
  assert.equal(callbackTimePhrase("morning"), "in the morning (9 AM–12 PM)");
  assert.equal(callbackTimePhrase("anytime"), "at any time");
  assert.equal(callbackTimePhrase("nope"), "");
});

const BACKEND = [
  ["Comprehensive/Beginner's course", 10000, 10], ["Demo Class", 399, 1], ["Mini Course - Parking", 2000, 2], ["Mini Course - Flyover", 2000, 2], ["Mini Course - Slopes", 2000, 2],
  ["Mini Course - Traffic", 4000, 4], ["Mini Course - Parking + Flyover", 4000, 4], ["Mini Course - Slopes + Parking", 4000, 4], ["Mini Course - Traffic + Flyover ", 6000, 6],
  ["Mini Course - Traffic + Parking", 6000, 6], ["Mini Course - Traffic + Flyover + Parking", 8000, 8],
].map(([name, price, totalLessons], i) => ({ id: `c${i}`, name, price, totalLessons, description: "" }));

test("course names and one-line descriptions come from the document; the backend names stay untouched", () => {
  const shown = decorateCourses(BACKEND);
  assert.deepEqual(shown.map((c) => c.name), ["Beginner Driving Course", "Demo Lesson", "Parking", "Flyover", "Slopes", "Traffic", "Parking + Flyover", "Slopes + Parking", "Traffic + Flyover", "Traffic + Parking", "Traffic + Flyover + Parking"]);
  assert.ok(shown.every((c) => c.description.length > 10 && !/Mini Course/.test(c.name)));
  assert.equal(shown[0].description, "Never driven? Start here. First gear to Bengaluru traffic.");
  assert.equal(shown[1].description, "One hour with an instructor. Zero commitment.");
  assert.equal(BACKEND[2].name, "Mini Course - Parking", "the input is not changed");
  // a course the document does not know keeps its own name (prefix dropped) and its own description
  const [extra] = decorateCourses([{ id: "x", name: "Mini Course - Night driving", description: "After dark.", price: 1 }]);
  assert.deepEqual([extra.name, extra.description], ["Night driving", "After dark."]);
  assert.equal(displayCourseName("Mini Course - Traffic + Flyover "), "Traffic + Flyover");
});

test("order on the page: the Demo Lesson right below the featured course, then the modules shortest to longest", () => {
  const shown = decorateCourses(BACKEND);
  const featured = shown[0];
  const order = orderModules(shown.filter((c) => c !== featured)).map((c) => c.name);
  assert.equal(order[0], "Demo Lesson");
  const lessons = orderModules(shown.filter((c) => c !== featured)).slice(1).map((c) => c.totalLessons);
  assert.deepEqual(lessons, [...lessons].sort((a, b) => a - b));
});

test("licence help: 'Learner's + driving licence' / 'Learner's licence only' replace the server's names; other lines are untouched", () => {
  const q = decorateQuote({ offers: [{ code: "rto_4w_ll_dl", name: "4W Learner's + Driving Licence", price: 4000 }, { code: "rto_4w_ll", name: "4W Learner's Licence", price: 1000 }], lines: [{ code: "rto_4w_ll_dl", name: "4W Learner's + Driving Licence", price: 4000 }, { code: "rto_2w_ll", name: "2W Learner's Licence", price: 800 }], summary: { total: 4000 } });
  assert.deepEqual(q.offers.map((o) => o.name), ["Learner's + driving licence", "Learner's licence only"]);
  assert.equal(q.lines[1].name, "2W Learner's Licence");
  assert.equal(q.summary.total, 4000);
  assert.equal(decorateQuote(null), null);
});

test("outside our area: the city and area come out of the address text, and nothing is invented", () => {
  assert.deepEqual(cityAndArea("1777, near DCB Bank, Kurla West, Mumbai, Maharashtra 400070, India"), { area: "Kurla West", city: "Mumbai" });
  assert.deepEqual(cityAndArea("Pune"), { area: "", city: "Pune" });
  assert.deepEqual(cityAndArea(""), { area: "", city: "" });
});

// ───────── the waitlist is a lead (tagged "Waitlist · <city>") the moment the visitor asks to be told
const T0 = new Date("2026-12-09T10:00:00Z");
const iso = (m) => new Date(T0.getTime() + m * 60_000).toISOString();
const SETTINGS = readSyncSettings({ mode: "shadow", wait_minutes: 60, enabled_from: iso(-1000) });
const waitlisted = (city) => ({
  lead: { id: "l1", name: "Asha", email: "", phone10: "9000099701", lead_source: "funnel_entry", created_at: iso(0), last_activity_at: iso(5) },
  events: [{ event_name: "page_viewed", occurred_at: iso(1), properties: { page_key: "booking_not_in_zone" } }, { event_name: "waitlist_joined", occurred_at: iso(2), properties: { city, area: "Kurla West" } }],
  bookings: [], shortages: [], callbacks: [],
});

test("waitlist: an outside-area visitor who asked to be told becomes a lead AT ONCE (not after the quiet wait), tagged with the city", () => {
  const s = waitlisted("Mumbai");
  const d = buildDraft(s);
  assert.equal(d.signals.waitlist, "Mumbai");
  assert.deepEqual(decide(s, d, SETTINGS, new Date(T0.getTime() + 6 * 60_000)), { state: "ready", endReason: "outside_area" });
  assert.match(buildNote(d, "outside_area"), /^Waitlist · Mumbai\./);
  const lead = buildLeadFromRules(d, "outside_area", { stage: "S", nowIso: iso(10) });
  assert.match(lead.additionalNotes, /^Waitlist · Mumbai\./);
  assert.match(lead.nextFollowUpNotes, /On the waitlist for Mumbai/);
  assert.match(lead.nextFollowUpNotes, /no call needed now/);
  // without the waitlist the same visitor is still a lead, after the wait
  const plain = { ...s, events: [s.events[0]] };
  assert.equal(decide(plain, buildDraft(plain), SETTINGS, new Date(T0.getTime() + 6 * 60_000)).state, "draft");
  assert.equal(decide(plain, buildDraft(plain), SETTINGS, new Date(T0.getTime() + 5 * 60_000 + 61 * 60_000)).endReason, "outside_area");
});

// ───────── wording in the pages
test("the home page, sign-up window and page 1 carry the document's words", () => {
  const home = read("src/pages/LandingPage.jsx") + read("src/components/booking/HomepageLocationSearch.jsx");
  assert.match(home, />Start learning</);
  assert.match(home, /A 10-lesson method, a dual-control car and an instructor who's seen/);
  assert.match(home, /Govt-licensed driving school/);
  assert.match(home, /Car driving classes in Bengaluru, done properly/);
  const gate = read("src/components/booking/FunnelEntryGate.jsx");
  assert.match(gate, /Let's get you on the road/);
  assert.match(gate, /Just your name and number\. We'll only use them for your booking\./);
  assert.doesNotMatch(gate, /We use your number only/);
  assert.match(gate, /data-testid="entry-close"/);
  assert.match(read("src/pages/booking/BookingFlowPage.jsx"), /onClose=\{\(\) => navigate\("\/", \{ state: \{ keepLocation: true \} \}\)\}/);
  const q = read("src/components/booking/ServiceQualification.jsx");
  for (const t of ["Do you have a car licence?", "Do you have a two-wheeler licence?", "Where was your two-wheeler licence issued?", "Yes, a driving licence", "Yes, a learner's licence", "Your learner's licence comes first"]) assert.ok(q.includes(t), t);
  assert.match(read("src/components/booking/BookingStepper.jsx"), /About you[\s\S]{0,80}Course & time[\s\S]{0,80}Review & pay/);
  assert.doesNotMatch(read("src/App.jsx"), /SignupPopup/, "the home pop-up is removed");
});

test("page 2: Step 2 of 3, the course page and the schedule use the document's words", () => {
  const page = read("src/pages/booking/SchedulePage.jsx");
  assert.match(page, /Step 2 of 3/);
  assert.match(page, /Review &amp; pay|Review & pay/);
  assert.match(page, /Reserve my place/);
  const sel = read("src/components/booking/CourseSelector.jsx");
  assert.match(sel, /Most popular/);
  assert.match(sel, /Already driving\? Fix just the one thing that scares you\./);
  const prefs = read("src/components/booking/LearnerOnboardingPreferences.jsx");
  for (const t of ["When do you want to start?", "When are you free?", "Tick every time that works. More ticks, earlier start.", "I'm free any time", "Same times every day", "Show my schedule", "Greyed-out dates are booked or kept free so we can assign your instructor."]) assert.ok(prefs.includes(t), t);
  const plan = read("src/components/booking/CoursePlanList.jsx");
  for (const t of ["One lesson per day, with at most one day off between lessons.", "Tap Change to see available alternatives.", "We'll confirm the final schedule with you after booking.", "Use this time", "\"times\"} free"]) assert.ok(plan.includes(t), t);
  assert.match(read("src/components/booking/HoldTimer.jsx"), /Your lessons are held for/);
  assert.match(read("src/components/booking/PreferredSlotCallback.jsx"), /Times don't work\? We'll call you/);
  // the callback link sits below the lesson list (it is a child of the list, rendered after the note)
  assert.match(page, /<\/CoursePlanList>|notice=\{plan\?\.notice \|\| null\}\s*>/);
  const guide = read("src/services/bookingErrorGuide.js");
  assert.match(guide, /Those times are fully booked/);
  assert.match(guide, /Add a few more times or pick a later start date\./);
  assert.match(guide, /We can start you a little later/);
});

test("review and pay: Step 3 of 3, 'Your plan', the payment card and the pay button", () => {
  const rv = read("src/pages/booking/ReviewPaymentPage.jsx");
  assert.match(rv, /Almost in the driver's seat/);
  assert.match(rv, /Check your plan, add your details and pay to lock your lessons\./);
  assert.match(rv, /Check your plan, add your details and pay\. We'll start on your licence right away\./);
  assert.match(rv, /Please enter your pickup address/);
  const pay = read("src/components/booking/PaymentSection.jsx");
  assert.match(pay, /How do you want to pay\?/);
  assert.match(pay, /Secure payment with UPI, cards or netbanking/);
  assert.match(pay, /Pay \{formatINR\(payNow\)\} securely/);
  assert.match(pay, /We confirm your lessons as soon as your payment goes through\./);
  assert.match(read("src/components/booking/SelectionsSummary.jsx"), /Your plan/);
  assert.match(read("src/components/booking/CustomerDetails.jsx"), /Flat no\., building, street, landmark/);
});

test("licence help (no car licence): the document's section, popup and own-LL card", () => {
  const sec = read("src/components/booking/LicenceServiceSection.jsx");
  for (const t of ["We've added licence help for you", "You need a learner's licence before your first lesson. We handle the forms, documents and RTO visits.", "How do you want to handle your licence?", "We do it all, LL now and DL test later.", "We get your LL made; you handle the DL test.", "I'll get my own LL", "You arrange it; our team will call you to plan your lessons.", "You're getting your own learner's licence", "Changed your mind? Add"]) assert.ok(sec.includes(t), t);
  assert.doesNotMatch(sec, /Your course stays valid for X days|change or cancel/);
});

test("the four confirmations each have their own headline; the checkout page has no Lane-app button", () => {
  const ok = read("src/pages/booking/BookingSuccess.jsx");
  for (const t of ["You're booked. Seatbelt on!", "Payment done. Locking your lessons.", "You're in! Licence first.", "You're in! Over to your LL.", "One thing before Day 1", "What we need from you", "Upload documents in the Lane app", "Send on WhatsApp", "If we can't confirm these exact times, we'll call you to find new ones. Your payment is safe.", "Due after your first lesson"]) assert.ok(ok.includes(t), t);
  assert.doesNotMatch(ok, /a lesson a day keeps the potholes away/);
  assert.doesNotMatch(read("src/pages/booking/ReviewPaymentPage.jsx"), /Onboarding form in the Lane app/);
  const err = read("src/pages/booking/BookingErrorPage.jsx");
  assert.match(err, /Someone beat you to those times/);
  assert.match(err, /Pick new times/);
  const exp = read("src/components/booking/CallbackRequestButton.jsx");
  for (const t of ["Phone Number", ">Name", "Call me back", "/book/callback-thanks"]) assert.ok(exp.includes(t), t);
});

test("confirmation onboarding and document uploads open the Lane learner app login", () => {
  const login = "https://inlane-web-app.vercel.app/login";
  assert.equal(LANE_APP_URL, login);
  assert.equal(LANE_DOCUMENT_UPLOAD_URL, login);
  const success = read("src/pages/booking/BookingSuccess.jsx");
  assert.match(success, /href=\{LANE_APP_URL\}[^>]*data-testid="onboarding-button"/);
  assert.match(success, /href=\{LANE_DOCUMENT_UPLOAD_URL\}[^>]*data-testid="onboarding-button"/);
});

test("the reservation flow (area opening soon): amber card, banner, popup and payment page", () => {
  assert.match(read("src/components/booking/BookingLocationSelector.jsx"), /Lane is starting in .* soon\./);
  assert.match(read("src/pages/booking/SchedulePage.jsx"), /Reserve now with .* Fully refundable if we can't assign an instructor\./);
  const dp = read("src/components/booking/DpDialog.jsx");
  for (const t of ["Reserve your place", "We're adding instructors in your area.", "Adjusted against your course fee when your instructor is assigned.", "Refunded in full if we can't assign one.", "Preferred start date", "I'm free any time", "Tick the times that suit you", "E.g. I'm a nervous driver, or weekends only"]) assert.ok(dp.includes(t), t);
  const page = read("src/pages/booking/DownPaymentPage.jsx");
  for (const t of ["Reservation (pay today)", "Pay later, when your instructor is assigned", "Instructor assigned:", "No instructor:", "Secure payments by Razorpay"]) assert.ok(page.includes(t), t);
});

test("SEO: titles and descriptions from the document; booking pages noindex,follow", () => {
  assert.match(read("index.html"), /Car Driving School in Bangalore \| Lessons from 399 \| Lane/);
  assert.match(read("src/utils/seoData.js"), /Learn to drive in Bengaluru with Lane, a govt-licensed driving school\./);
  assert.match(read("src/utils/seoData.js"), /Driving School in \$\{location\} \| Car Driving Classes \| Lane/);
  assert.match(read("src/components/booking/BookingChrome.jsx"), /noindex, follow/);
  assert.match(read("src/pages/booking/NotInActivationZonePage.jsx"), /Lane is coming to your city/);
});

test("names used everywhere: sentence-case menu, 'Licence help', and no old words in the customer-facing booking screens", () => {
  const nav = read("src/components/Navbar.jsx");
  for (const t of ["Beginner course", "Skill modules", "Licence help", "Demo lesson", "Learn to drive", "Buy & sell car"]) assert.ok(nav.includes(t), t);
  // comments stripped; only the screens a customer can reach today
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  for (const f of ["src/components/booking/SalesCallbackCard.jsx", "src/components/booking/CallbackConfirmDialog.jsx", "src/pages/booking/CallbackThankYouPage.jsx", "src/pages/booking/NotInActivationZonePage.jsx", "src/pages/booking/BookingSuccess.jsx", "src/pages/booking/BookingErrorPage.jsx", "src/components/booking/LicenceServiceSection.jsx", "src/components/booking/CoursePlanList.jsx", "src/components/booking/PaymentSection.jsx", "src/services/bookingErrorGuide.js", "src/components/booking/ServiceQualification.jsx"]) {
    const t = strip(read(f));
    assert.doesNotMatch(t, /trainer|Operations team|licence team|Sales team|RTO services|\bAdd-ons?\b|\blicense\b/i, f);
  }
});

test("prices read '₹10,000' (never Rs); the home stats live in one config; the home page carries DrivingSchool data from the site footer", () => {
  const api = read("src/services/bookingApi.js");
  assert.match(api.slice(api.indexOf("export function formatINR")), /₹/);
  assert.match(read("src/config/homeStats.js"), /HOME_STATS/);
  const home = read("src/pages/LandingPage.jsx");
  assert.match(home, /"@type": "DrivingSchool"/);
  assert.match(home, /KA032026DSL00004/);
  assert.doesNotMatch(home, /aggregateRating/, "no rating count is invented");
});
