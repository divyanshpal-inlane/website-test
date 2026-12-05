// Journey analytics for the booking flow, on top of the existing funnel event log (utils/funnelTracking.js).
// Each event carries the journey step it happened on (`page_key`, a stable name from the page tracker) and a timestamp
// (the log stamps `occurred_at`). Nothing here knows about the CRM: the log is the single source a CRM hook can read later.
//
//   start_date_selected      a class start date was picked
//   time_preference_changed  the time preference grid changed
//   journey_back_clicked     the customer went back a step
//   journey_exited           the customer left the booking journey (tab closed, or moved to a page outside it)
//   expert_contact_requested the "Talk to an expert" button (an existing event; see TalkToExpertButton)
//   page_viewed / course_selected / rto_services_changed / service_selected   already tracked elsewhere
import { trackFunnelEvent } from "./funnelTracking.js";
import { resolvePage } from "./funnelPageTracker.js";

/** The journey step the customer is on now. */
export function currentPageKey() {
  try {
    return resolvePage(window.location.pathname)?.pageKey || "other";
  } catch {
    return "other";
  }
}

let counter = 0;

/**
 * Report a repeatable journey event. The idempotency target is unique per call (these events may legitimately happen
 * many times in a session), so each one is stored.
 */
export function trackJourneyEvent(eventName, properties = {}) {
  counter += 1;
  return trackFunnelEvent(
    eventName,
    { page_key: currentPageKey(), ...properties },
    { target: `${Date.now()}-${counter}` },
  );
}

/** The page the customer is returning to, by path (for `journey_back_clicked`). */
export function pageKeyForPath(path) {
  try {
    return resolvePage(path)?.pageKey || "other";
  } catch {
    return "other";
  }
}

/** The customer went back from the current step to `targetPath`. */
export function trackBack(targetPath) {
  return trackJourneyEvent("journey_back_clicked", { target_page_key: pageKeyForPath(targetPath) });
}

/**
 * Report that the customer left the journey. Called on `pagehide` (tab closed / navigated away) while on a booking
 * step. The request is sent with keepalive, so it survives the unload.
 */
export function trackExit() {
  const key = currentPageKey();
  if (!key.startsWith("booking_")) return Promise.resolve(false);
  if (key === "booking_success" || key === "booking_callback_thanks") return Promise.resolve(false); // a finished journey is not an exit
  return trackFunnelEvent("journey_exited", { page_key: key }, { target: `${Date.now()}` });
}
