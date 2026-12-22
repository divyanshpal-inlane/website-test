// Journey configuration: the few switches the booking journey reads, in ONE place.
// Every value can be overridden at build time with a Vite env variable, so none of them is hard-coded in a component.
//
//   VITE_OPERATIONAL_WINDOW_DAYS   days from today during which no class start date can be picked (default 10).
//                                  Our Operations team coordinates those dates with the customer.
//   VITE_DP_EARLIEST_START_DAYS    days from today before the first date the down-payment preferences calendar offers (default 10).
//   VITE_SHOW_INSTRUCTOR_NAMES     "false" hides instructor names everywhere (default: shown, for the testing phase).
//                                  MUST be set to "false" before the production release.
//   VITE_LL_SELF_ARRANGE           "off" hides the "Bring my own LL" option in the licence popup (default: on).
//   VITE_TALK_TO_EXPERT            "off" hides the floating "Talk to an expert" button (default: on).
//   VITE_EXPERT_PHONE              the number the button offers to call (default: the number already in the site footer).
//
// `import.meta.env` is replaced by Vite; the `?? {}` keeps this importable from a plain Node test.
const ENV = import.meta.env ?? {};

const wholeNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

// The down payment's preferences calendar: the first date offered is this many days from today (default 10).
export const DP_EARLIEST_START_DAYS = wholeNumber(ENV.VITE_DP_EARLIEST_START_DAYS, 10);
export const OPERATIONAL_WINDOW_DAYS = wholeNumber(ENV.VITE_OPERATIONAL_WINDOW_DAYS, 10);
export const SHOW_INSTRUCTOR_NAMES = String(ENV.VITE_SHOW_INSTRUCTOR_NAMES ?? "true").toLowerCase() !== "false";
// "I'll get my own LL": available. Choosing it is a callback, exactly like "no 4W licence + a 2W licence from another state": the
// customer is told our team will call, a CALL BACK lead is created, and booking stays closed until that call. Set
// VITE_LL_SELF_ARRANGE=off to hide the option again (a kill switch, not a rollout flag).
export const LL_SELF_ARRANGE_ENABLED = String(ENV.VITE_LL_SELF_ARRANGE ?? "on").toLowerCase() !== "off";
// Where "Refer & Earn" (navbar, confirmation page) goes. No referral page exists on the website yet, so by default it opens the Lane
// app sign-in (where learners have their referral code). Override with VITE_REFER_URL once a real page exists.
export const REFER_AND_EARN_URL = ENV.VITE_REFER_URL || "https://inlane.in/signup";
// After booking, learners sign in to the Lane app for onboarding or document uploads.
const LEARNER_APP_LOGIN_URL = "https://inlane-web-app.vercel.app/login";
export const LANE_APP_URL = ENV.VITE_LANE_APP_URL || LEARNER_APP_LOGIN_URL;
export const LANE_DOCUMENT_UPLOAD_URL = ENV.VITE_LANE_DOCUMENT_UPLOAD_URL || LEARNER_APP_LOGIN_URL;
export const TALK_TO_EXPERT_ENABLED = String(ENV.VITE_TALK_TO_EXPERT ?? "on").toLowerCase() !== "off";
// The WhatsApp chat the funnel offers (confirmation pages, thank-you pages, the expert window). ONE number, here.
export const WHATSAPP_URL = ENV.VITE_WHATSAPP_URL || "https://wa.me/916366212914";
// The hours the expert line is staffed, said in the "Talk to an expert" window. PLACEHOLDER from the content document: confirm before
// launch (set VITE_EXPERT_HOURS, or "" to hide the sentence).
export const EXPERT_HOURS = ENV.VITE_EXPERT_HOURS ?? "9 AM–9 PM";
export const EXPERT_PHONE = ENV.VITE_EXPERT_PHONE || "+916366212914";
export const EXPERT_PHONE_LABEL = ENV.VITE_EXPERT_PHONE ? ENV.VITE_EXPERT_PHONE : "+91 63662 12914";

/** An instructor's name for display, or "" when names are switched off. Use this everywhere a name is shown. */
export const visibleInstructorName = (name) => (SHOW_INSTRUCTOR_NAMES && typeof name === "string" ? name : "");

/**
 * The first class start date a customer can pick: `days` after today (India time). Dates before it are kept for our
 * Operations team to coordinate with the customer, so they are not offered.
 */
export function earliestStartISO(now = new Date(), days = OPERATIONAL_WINDOW_DAYS) {
  const ist = new Date(now.getTime() + 330 * 60_000 + days * 86_400_000);
  return ist.toISOString().slice(0, 10);
}
