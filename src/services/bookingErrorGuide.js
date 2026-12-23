// Maps booking flow error codes to human-friendly guidance: what went wrong
// (cause) and what the learner should do next (action). Every known code gets
// its own guidance; unknown/network errors fall back to a generic recovery
// message. Consumers pass a BookingApiError (or any object with .code/.message)
// and render <BookingErrorNotice error={...} />.

const GUIDES = {
  already_assigned: {
    title: "You already have an instructor for this course",
    reason:
      "You already have lessons booked for this course, and one course is always taught by the same instructor. That instructor can't take the lessons at the dates or times you picked.",
    action:
      "Pick a different start date or other times, or contact us if you'd like to change your instructor. Nothing has been charged.",
  },
  insufficient_slots: {
    title: "We can start you a little later",
    reason: "Not enough free times from this date.",
    action: "Try a later start or add more times.",
  },
  no_availability: {
    title: "Those times are fully booked",
    reason: "Add a few more times or pick a later start date.",
    action: "Or let us find a slot for you.",
  },
  contention: {
    title: "Those times were just taken",
    reason: "Another learner booked them while we were building your schedule.",
    action: "Pick your times again.",
  },
  slot_conflict: {
    title: "That time was just taken",
    reason: "Another booking grabbed one of the times while you were choosing. Your previous choices were released.",
    action: "Pick a fresh time from the updated list and try again.",
  },
  hold_invalid: {
    title: "Your held lessons changed",
    reason: "The lessons we held for you no longer match this plan, so they can't be booked as they are.",
    action: "Pick your times again. Nothing has been charged.",
  },
  lead_required: {
    title: "Share your details to hold this time",
    reason: "We hold lessons only for customers we can contact, so we need your name and mobile number first.",
    action: "Enter your details in the box that opens, then we'll hold your times.",
  },
  slots_timeout: {
    title: "Availability is taking too long",
    reason: "The check didn't finish in time, so we couldn't confirm free times.",
    action: "Try again. Your choices are kept on this page.",
  },
  hold_expired: {
    title: "Your hold has ended",
    reason: "Lessons are only held for a short time while you pay. That time passed, so we released them.",
    action: "Pick fresh times. Nothing has been charged.",
  },
  slot_not_found: {
    title: "That lesson is no longer available",
    reason: "The lesson you were changing was released while you were working on it.",
    action: "Refresh the list and pick another time.",
  },
  payment_not_completed: {
    title: "Payment isn't confirmed yet",
    reason: "We couldn't find a completed payment for this booking.",
    action: "Complete your payment first, then come back and retry.",
  },
  payment_verification_failed: {
    title: "We couldn't verify your payment",
    reason: "The payment we received didn't match this booking's order.",
    action: "Try the payment again. If any amount was charged, it is automatically refunded.",
  },
  payment_failed: {
    title: "The payment didn't go through",
    reason: "Your payment for this booking was not completed.",
    action: "Check your payment method and try again, or contact us if the money was deducted.",
  },
  payment_cancelled: {
    title: "Payment was cancelled",
    reason: "You closed the payment window before completing the checkout.",
    action: "Your booking and held times are still intact. Click Pay securely to try again, or switch between paying in full and paying half first.",
  },
  payment_recovery_required: {
    title: "Checking your payment status",
    reason: "A previous payment attempt is still being verified with the payment gateway.",
    action: "Wait a few seconds and retry on this page — do not start another booking or pay twice.",
  },
  payment_gateway_unavailable: {
    title: "Could not reach the payment gateway",
    reason: "The payment gateway did not respond in time.",
    action: "Retry on this page in a moment — do not start a new booking or pay again.",
  },
  payment_verification_unavailable: {
    title: "Unable to confirm your payment yet",
    reason: "We couldn't reach Razorpay to verify your payment right now.",
    action: "Wait a moment and click Pay securely again to re-verify — you will not be charged twice.",
  },
  payment_mode_changed: {
    title: "Payment settings changed",
    reason: "This booking was started under a different payment mode.",
    action: "Please start a fresh booking or contact support if you already paid.",
  },
  booking_not_payable: {
    title: "This booking is no longer awaiting payment",
    reason: "The booking has already been paid, confirmed, or closed.",
    action: "Refresh the page or start a new booking if needed.",
  },
  booking_checkout_not_ready: {
    title: "Checkout needs a fresh booking",
    reason: "This booking was created before the current payment setup.",
    action: "Please start a fresh booking from the schedule step.",
  },
  payment_not_configured: {
    title: "Online payments are temporarily unavailable",
    reason: "The payment gateway is not configured for this environment right now.",
    action: "Please try again shortly or contact support.",
  },
  booking_abandoned: {
    title: "This booking was abandoned",
    reason: "The booking sat unpaid past its window and was closed automatically.",
    action: "Start a fresh booking — your previous choices are gone.",
  },
  booking_disabled: {
    title: "Online booking isn't available right now",
    reason: "We've paused online bookings at the moment.",
    action: "Check back soon, or call us and we'll set things up for you on a call.",
  },
  invalid_state: {
    title: "This booking is in a state we can't work with",
    reason: "The booking moved into a state that doesn't allow this action.",
    action: "Go back to the schedule step and restart, or contact support.",
  },
  amount_mismatch: {
    title: "The amount didn't match your plan",
    reason: "The price changed between your review and this payment.",
    action: "Go back, re-check your plan, and complete the payment again.",
  },
  area_not_found: {
    title: "We couldn't find that area",
    reason: "The area you picked is no longer in our booking list.",
    action: "Choose a different area from the list.",
  },
  course_not_found: {
    title: "We couldn't find that course",
    reason: "The course you picked is no longer available.",
    action: "Choose another course from the list.",
  },
  addon_not_found: {
    title: "We couldn't find that licence help",
    reason: "A licence help option you selected is no longer offered.",
    action: "Re-check your choices and try again.",
  },
  course_not_configured: {
    title: "This course isn't ready for booking",
    reason: "The course is missing its lesson count configuration.",
    action: "Pick a different course, or contact us to book this one manually.",
  },
  gateway_unsupported: {
    title: "We can't take payment for this booking",
    reason: "The configured payment method isn't supported.",
    action: "Contact us and we'll arrange your payment.",
  },
  instructor_unavailable: {
    title: "Your instructor isn't available anymore",
    reason: "The instructor assigned to your lesson is no longer taking bookings.",
    action: "Pick your times again to see who is free now.",
  },
  validation_error: {
    title: "Some details need a second look",
    reason: "One or more fields didn't pass our checks.",
    action: "Fix the highlighted details and try again.",
  },
  server_error: {
    title: "Something went wrong on our side",
    reason: "Our server hit a problem while handling your request.",
    action: "Wait a moment and try again. If it keeps happening, contact support.",
  },
  request_failed: {
    title: "Something went wrong on our side",
    reason: "We couldn't reach our booking service.",
    action: "Check your connection and try again in a moment.",
  },
};

const FALLBACK = {
  title: "Something went wrong",
  reason: "We couldn't complete this action.",
  action: "Please try again in a moment. If it keeps happening, contact our support team.",
};

export function guideForCode(code, message) {
  return GUIDES[code] || FALLBACK;
}

export function guideForError(error) {
  if (error && typeof error === "object" && error.code) {
    return guideForCode(error.code, error.message);
  }
  // No recognised code — could be a pure validation/field error ({ message })
  // thrown by the form, an unexpected server response, or a network blip. If
  // there IS a message, surface that message as the reason so nothing is
  // hidden; the generic recovery still supplies the title and the action.
  if (error && typeof error === "object" && error.message) {
    return { ...FALLBACK, reason: error.message };
  }
  return { ...FALLBACK, reason: null };
}

export function errorTitle(error) {
  if (error && typeof error === "object" && error.code) {
    const guide = GUIDES[error.code];
    if (guide) return guide.title;
  }
  return FALLBACK.title;
}