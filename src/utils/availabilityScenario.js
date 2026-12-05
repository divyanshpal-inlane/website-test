// The three availability situations the schedule step can end in, from the scheduler's answer. Pure.
//
//   "none"           no slot and no start date: nothing fits the customer's times at all
//   "slots_no_date"  slots exist, but no start date works from the one chosen (not enough free lessons in a row)
//   "available"      slots are available for the preferences
//
// `failureCode` is the scheduler's lower-cased failure code (see services/bookingErrorGuide.js).
export const SCENARIOS = {
  NONE: "none",
  SLOTS_NO_DATE: "slots_no_date",
  AVAILABLE: "available",
};

export function availabilityScenario({ planOk, failureCode } = {}) {
  if (planOk === true) return SCENARIOS.AVAILABLE;
  const code = String(failureCode || "").toLowerCase();
  if (code === "insufficient_slots" || code === "already_assigned") return SCENARIOS.SLOTS_NO_DATE;
  if (code === "no_availability") return SCENARIOS.NONE;
  return null; // not an availability situation (a timeout, a conflict, ...): the generic error notice handles it
}

/**
 * The scheduler's note under a plan. A note about the next / following / second month is never shown (the customer is not told
 * how the course spreads over months); any other note is.
 */
export function customerSafeNotice(message) {
  if (typeof message !== "string" || !message.trim()) return null;
  return /\b(next|following|second)\s+month\b/i.test(message) ? null : message;
}

export const AVAILABLE_NOTE =
  "Slots are available for your preferences. This is your preferred schedule: our Operations team confirms the final classes with you.";
