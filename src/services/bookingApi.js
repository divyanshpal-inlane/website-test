import { supabase } from "../supabaseClient";
import { getFunnelAttribution, getFunnelSessionId, resetFunnelSession } from "../utils/funnelTracking";

export class BookingApiError extends Error {
  constructor(message, { code, status, details } = {}) {
    super(message);
    this.name = "BookingApiError";
    this.code = code || "request_failed";
    this.status = status || 0;
    this.details = details;
  }
}

async function parseError(error) {
  let status = 0;
  let payload = null;
  const ctx = error && error.context;
  if (ctx && typeof ctx.status !== "undefined") status = ctx.status;
  if (ctx && typeof ctx.clone === "function") {
    try {
      payload = await ctx.clone().json();
    } catch (_) {
      payload = null;
    }
  } else if (error && error.data) {
    payload = error.data;
  }
  const err = (payload && payload.error) || {};
  return new BookingApiError(
    err.message || error?.message || "Something went wrong. Please try again.",
    {
      code: err.code || (status >= 500 ? "server_error" : "request_failed"),
      status,
      details: err.details,
    },
  );
}

async function invoke(name, body) {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    const issue = await parseError(error);
    if (issue.code === "purchase_complete" && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("funnel-purchase-complete", { detail: issue.message }));
    }
    if (issue.code === "callback_already_requested" && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("funnel-callback-requested", { detail: issue.message }));
    }
    throw issue;
  }
  if (data && data.success === false) {
    throw new BookingApiError(data.error || "Request failed", {
      code: "request_failed",
      status: data.status || 0,
    });
  }
  return data;
}

/**
 * The booking catalogue. The server decides, per session, whether prices are
 * shown. The browser only states which session it is and presents any unlock
 * proof it holds. It never sends a variant or an "unlocked" flag.
 */
export function checkFunnelPurchase() {
  return invoke("funnel-entry-capture", withSession({ action: "purchase_status" }));
}

export function getBookingConfig() {
  const sessionId = getFunnelSessionId();
  return invoke("get-booking-config", {
    client_session_id: sessionId,
  });
}

/**
 * The visitor's name and phone, given as they enter the funnel. Creates or matches the lead; sends nothing to any CRM
 * (a visitor who does not pay is sent later by the server).
 */
export async function captureFunnelEntry({ name, phone, email, pickup }, { rotateOnConflict = false } = {}) {
  const call = () =>
    invoke(
      "funnel-entry-capture",
      withSession({
        name,
        phone,
        ...(email ? { email } : {}),
        ...(pickup?.locationName && Number.isFinite(pickup.latitude) && Number.isFinite(pickup.longitude)
          ? { location_label: pickup.locationName, latitude: pickup.latitude, longitude: pickup.longitude, selected_at_ms: Date.now() } : {}),
        page_path: typeof window !== "undefined" ? window.location.pathname : "/",
        attribution: getFunnelAttribution(),
      }),
    );
  try {
    return await call();
  } catch (error) {
    // This browser tab's session already belongs to another phone number (a different person, or a corrected number).
    // At the very start of the journey that is safe to fix: take a new session and try once more.
    if (rotateOnConflict && error?.code === "session_identity_conflict") {
      resetFunnelSession();
      return call();
    }
    throw error;
  }
}

export function requestFunnelContactCode(channel, destination) {
  return invoke("funnel-contact-otp", withSession({ action: "send", channel, destination }));
}

export function verifyFunnelContactCode(channel, destination, challengeId, code) {
  return invoke("funnel-contact-otp", withSession({ action: "verify", channel, destination, challengeId, code }));
}

/**
 * Submit the "Unlock course pricing" sheet. On success the server returns the
 * unlock proof, which the caller stores and then re-fetches the catalogue with.
 * This call sends to NO downstream CRM or sheet.
 */
export function capturePriceUnlock({ name, phone, email, courseId, courseCode }) {
  return invoke(
    "price-unlock-capture",
    withSession({
      name,
      phone,
      email,
      course_id: courseId ?? null,
      course_code: courseCode ?? null,
      page_path: typeof window !== "undefined" ? window.location.pathname : "/",
      attribution: getFunnelAttribution(),
    }),
  );
}

/**
 * Attach the funnel session id to every booking call.
 *
 * The server resolves the lead from this session, so the events it emits
 * (location_entered, slots_viewed, slot_selected, lead_captured,
 * payment_*, booking_confirmed) land in the right session and can be
 * back-stitched onto the lead once it is captured.
 */
function withSession(payload) {
  return { ...(payload || {}), client_session_id: getFunnelSessionId() };
}

export function checkLocationServiceability({ latitude, longitude, input_source, location_label }) {
  return invoke(
    "check-location-serviceability",
    withSession({ latitude, longitude, selected_at_ms: Date.now(), input_source, ...(location_label ? { location_label } : {}) }),
  );
}

/** Phase 3: the caller's live soft hold (null when none), used after a reload. */
export function getSoftHoldStatus() {
  return invoke("slot-hold", withSession({ action: "status" }));
}

/** Phase 3: release the caller's soft hold (best-effort; safe to call twice). */
export function releaseSoftHold(holdGroup) {
  return invoke("slot-hold", withSession({ action: "release", hold_group: holdGroup ?? null }));
}

/** Availability can hang on a slow network; give up after this long and let the customer retry. */
export const SLOTS_TIMEOUT_MS = 20000;

/** One availability attempt, with its own timeout. */
function slotsAttempt(params) {
  const call = invoke("get-booking-slots", withSession(params));
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new BookingApiError("Checking availability is taking longer than usual. Please try again.", { code: "slots_timeout", status: 0 })),
      SLOTS_TIMEOUT_MS,
    );
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

/**
 * A momentary server-side failure (gateway/worker restarted under load, or a dropped
 * connection). Not a timeout: a hung call is not retried, so a struggling server is
 * not hit twice as hard.
 */
const TRANSIENT_STATUS = new Set([0, 502, 503, 504, 546]);
export const isTransientSlotsError = (e) =>
  e instanceof BookingApiError && e.code !== "slots_timeout" && TRANSIENT_STATUS.has(e.status);

export const SLOTS_RETRY_DELAY_MS = 1200;

/**
 * Availability, plan preview, plan edit and the soft hold all go through here. They are
 * safe to repeat: reads change nothing, and asking again for the same held plan re-uses
 * the existing hold. One retry after a short pause hides a momentary server failure
 * from the customer; a second failure is shown as usual (with the Retry button).
 */
export async function getBookingSlots(params) {
  try {
    return await slotsAttempt(params);
  } catch (e) {
    if (!isTransientSlotsError(e)) throw e;
    await new Promise((resolve) => setTimeout(resolve, SLOTS_RETRY_DELAY_MS));
    return slotsAttempt(params);
  }
}

/**
 * The class scheduler (instructor + whole plan chosen and held in one step) builds every held plan, so
 * booking a held plan tells the server to book exactly that plan. Sent only when there is a hold: a
 * booking without slots (no 4W licence yet) is unchanged.
 */
export const SCHEDULER_VERSION = "learner_v3";

export function createBooking(payload) {
  return invoke(
    "create-booking",
    withSession({
      ...(payload || {}),
      ...(payload && payload.softHoldGroup ? { scheduler: SCHEDULER_VERSION } : {}),
    }),
  );
}

/** Live quote for the service-selection page (eligibility, mandatory services, prices). Advice only: the server recomputes at booking. */
export function getRtoQuote({ qualification, selected, courseId }) {
  return invoke("rto-quote", { qualification, selected: selected || [], courseId: courseId || null });
}

export function confirmBooking(bookingId) {
  return invoke("confirm-booking", withSession({ bookingId }));
}

// ---------------------------------------------------------------------------
// Down payment (DP) flow: shown only when the server reports a genuine instructor shortage (see
// supabase/functions/priority-hold and _shared/dpHandler.ts). The server sets the amount.
// ---------------------------------------------------------------------------

/** Server settings for the DP flow. A failure means "off". */
export async function getDpConfig() {
  try {
    return await invoke("priority-hold", { action: "config" });
  } catch (_) {
    return { enabled: false, amount: 0, paymentMode: "live" };
  }
}

export function getDpRequest(shortageId) {
  return invoke("priority-hold", withSession({ action: "get", shortage_id: shortageId }));
}

/** Store the customer's scheduling preferences. Needs a captured lead (lead_required otherwise). */
export function saveDpPreferences({ shortageId, courseId, preferences, locality, licence, licenceType, service }) {
  return invoke(
    "priority-hold",
    withSession({
      action: "save_preferences",
      shortage_id: shortageId,
      course_id: courseId || null,
      preferences,
      locality: locality ?? "",
      licence: licence ?? null,
      // CLASSES_ONLY (a 4W licence holder) | CLASSES_AND_RTO ("RTO + Class": no class scheduling is asked).
      service: service ?? null,
      // "LL for 4W" / "Yes, I have DL for 4W": stored with the token request and decides the sales-call note.
      licence_type: licenceType === "LL" || licenceType === "DL" ? licenceType : null,
    }),
  );
}

export function createDpOrder(shortageId) {
  return invoke("priority-hold", withSession({ action: "create_order", shortage_id: shortageId }));
}

export function reportDpPayment({ shortageId, outcome, razorpayOrderId, error }) {
  return invoke(
    "priority-hold",
    withSession({ action: "report_payment", shortage_id: shortageId, outcome, razorpay_order_id: razorpayOrderId, error: error ?? null }),
  );
}

export function confirmDpPayment({ shortageId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  return invoke(
    "priority-hold",
    withSession({
      action: "confirm",
      shortage_id: shortageId,
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: razorpaySignature,
    }),
  );
}

/**
 * "Our Sales team will call you back": the end of the branches with no 4W licence + no 2W LL/DL, or a 2W LL/DL from another
 * state. Stores the request (the server also calls a Cratio anchor, a labelled placeholder today). Needs the sign-up first.
 */
export function requestSalesCallback({ reason, answers, origin, bookingContext }) {
  return invoke("request-callback", withSession({ reason, answers, origin, bookingContext }));
}

/** The visitor picked when they would like Sales to call (after the request above was noted). */
export function setCallbackTime({ reason, preferredTime }) {
  return invoke("request-callback", withSession({ action: "set_time", reason, preferredTime }));
}

export function declineDp(shortageId) {
  return invoke("priority-hold", withSession({ action: "decline", shortage_id: shortageId }));
}

export function changeBookingSlot(params) {
  return invoke("change-booking-slot", withSession(params));
}

export function createRazorpayOrder(params) {
  return invoke("booking-razorpay-order", withSession(params));
}

export function verifyRazorpayPayment(params) {
  return invoke("booking-razorpay-verify", withSession(params));
}

/**
 * Keep the lesson times of a customer who is paying (call it when payment starts, then every minute while the payment window is
 * open). Resolves { held, expiresAt }. Rejects with code "hold_expired" when the reservation window already ended: nothing
 * was taken, the customer must pick times again.
 */
export function extendBookingHold(bookingId) {
  return invoke("booking-hold", withSession({ bookingId, action: "extend" }));
}

/** Read-only: is the hold of this booking still alive, and until when? */
export function getBookingHoldStatus(bookingId, { includePaymentPlan = false } = {}) {
  return invoke("booking-hold", withSession({ bookingId, action: "status", ...(includePaymentPlan && { includePaymentPlan }) }));
}

export function changeHeldBookingPaymentPlan(bookingId, installmentMode) {
  return invoke("booking-hold", withSession({ bookingId, installmentMode, action: "change_payment_plan" }));
}

export function approveBookingPayment(bookingId, installmentMode) {
  return invoke("approve-booking-payment", withSession({ bookingId, installmentMode }));
}

export function sendBookingOnboardingEmail(payload) {
  return invoke("send-booking-onboarding-email", payload);
}

export const isSlotConflict = (e) => e instanceof BookingApiError && e.code === "slot_conflict";

export const isHoldExpired = (e) => e instanceof BookingApiError && e.code === "hold_expired";
export const isHoldInvalid = (e) => e instanceof BookingApiError && e.code === "hold_invalid";
export const isLeadRequired = (e) => e instanceof BookingApiError && e.code === "lead_required";
export const isSlotConflictCode = (e) => e instanceof BookingApiError && e.code === "slot_conflict";

export function formatINR(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "₹0";
  return `₹${n.toLocaleString("en-IN", {
    maximumFractionDigits: n % 1 === 0 ? 0 : 2,
  })}`;
}