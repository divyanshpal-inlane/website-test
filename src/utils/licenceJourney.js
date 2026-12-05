// Page 1's decision tree after the activation-zone check. Pure: the UI only follows what this returns.
//
//   Do you have a 4W licence?
//   |- Yes, I have DL for 4W -> "Do you have a 2W LL/DL?" (recorded for Sales) -> classes (slots / down payment)
//   |- LL for 4W             -> classes (slots / down payment); no 4W LL is ever sold again
//   `- No license            -> "Do you have a 2W LL/DL?"
//        |- No  -> "What would you like?"  RTO + Class  |  RTO Only
//        `- Yes -> "Was it issued in the same state?"
//             |- No  -> Sales callback   (the ONLY case that ends in a callback)
//             `- Yes -> "What would you like?"  RTO + Class  |  RTO Only
//   (the two 4W services, LL and LL+DL, are picked on page 2)
//
// "No license" with RTO + Class never shows class scheduling (the learner's licence is made first); RTO Only shows no
// course either. Both are the server's existing journeys (service CLASSES_AND_RTO / RTO_ONLY).

import { SERVICES } from "./serviceSelection.js";

export const HOME_STATE_NAME = "Karnataka"; // rto_rules.home_state = KA on the server

export const NO_LICENCE_SERVICE = {
  RTO_AND_CLASS: SERVICES.CLASSES_AND_RTO,
  RTO_ONLY: SERVICES.RTO_ONLY,
};

export const emptyTwoWheeler = () => ({ has: null, sameState: null });

/**
 * Where the customer is in the tree. `step` is one of:
 *   licence | two_wheeler | same_state | service | callback | ready
 * `callbackReason` is set when step === "callback".
 */
export function journeyStep(form) {
  const status = form?.licences?.["4W"]?.status ?? null;
  const two = form?.twoWheeler || emptyTwoWheeler();
  if (!status) return { step: "licence" };

  // A 4W licence holder (DL or LL) is never asked about a two-wheeler licence: straight on to classes.
  if (status === "ll" || status === "dl") return { step: "ready" };

  // status === "none"
  if (two.has === null || two.has === undefined) return { step: "two_wheeler" };
  // No 2W licence: nothing to compare, straight to the choice. A 2W licence needs "same state?" first.
  if (two.has === true && (two.sameState === null || two.sameState === undefined)) return { step: "same_state" };
  if (two.has === true && two.sameState === false) return { step: "callback", callbackReason: "2w_other_state" };
  // No more "What would you like?": a customer with no 4W licence is shown the courses and the licence service on page 2.
  return { step: "ready" };
}

/** What the server's `twoWheelerAnswer` should carry (null when the question was not asked). */
export function twoWheelerAnswerFor(form) {
  // Only someone with no 4W licence is asked (a stale answer from an earlier choice is never sent).
  if ((form?.licences?.["4W"]?.status ?? null) !== "none") return null;
  const two = form?.twoWheeler;
  if (!two || typeof two.has !== "boolean") return null;
  return { has: two.has, sameState: two.has && typeof two.sameState === "boolean" ? two.sameState : null };
}

/** The answers the one Sales-callback request carries (the server re-checks them against the reason). */
export function callbackAnswersFor() {
  return { licence4W: "none", has2W: true, sameState: false };
}

/** Has a customer with no 4W licence answered everything page 1 asks (so their journey is course + licence service)? */
export function noLicenceReady(form) {
  const status = form?.licences?.["4W"]?.status ?? null;
  const two = form?.twoWheeler || emptyTwoWheeler();
  return status === "none" && (two.has === false || (two.has === true && two.sameState === true));
}

/** Does this journey ask for class slots / the schedule-preference form? Only a 4W licence holder buying classes. */
export const schedulesClasses = (form) => form?.service === SERVICES.CLASSES_ONLY;
