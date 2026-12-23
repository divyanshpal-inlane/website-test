// Create a direct online booking: validates everything server-side, upserts the
// learner by phone, snapshots the chosen course/add-ons, computes the price on
// the server, creates the enrollment (reused later by the existing
// create-razorpay-order) and — for licensed learners — derives the full course
// plan server-side from the customer's chosen FIRST lesson (one hidden
// instructor teaches Courses.total_lessons 1-hour lessons) and atomically
// reserves it as pending_payment Schedule rows held for the configured hold
// window. Idempotent via booking.idempotency_key.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { loadUiFlags, nameIfShown } from "../_shared/uiFlags.ts";
import { fetchAllScheduleWindow, fetchServiceZones, fetchActiveAreas, fetchInstructorRoster } from "../_shared/queries.ts";
import {
  assertHoldMatchesPlan,
  checkHoldForConversion,
  fetchHoldRows,
  findHoldConflicts,
  holdBelongsToLead,
  resolveSessionLead,
  fetchLiveSoftHolds,
  isUuid,
  markHoldConverted,
  releaseOtherSoftHolds,
  softHoldsToBlocks,
  type SoftHoldRow,
} from "../_shared/slotHolds.ts";
import { readBookingFlowConfig } from "../_shared/config.ts";
import { resolveServiceability } from "../_shared/serviceability.ts";
import { whiteZoneVerdict } from "../_shared/whiteZone.ts";
import { loadRtoCatalogue } from "../_shared/rtoCatalogue.ts";
import { WEBSITE_PRICING_PILOT_ENV, loadWebsiteCataloguePricing, websiteCoursePrice, websiteAddonPrice } from "../_shared/websiteCataloguePricing.ts";
import { normalizeLearnerPrefs, type LearnerPrefs } from "../_shared/learnerWindows.ts";
import { LEARNER_HORIZON_DAYS } from "../_shared/learnerWindowScheduler.ts";
import { caseTypeFor, includesClasses, legacyLicenceFields, normalizeQualification, resolveRto, schedulesClassesNow, validateSelection, type Line as RtoLine, type Qualification } from "../_shared/rtoEngine.ts";
import {
  computeBookingAmounts,
  bookingInstallment,
  isFullPaymentOnlyCourse,
  getHalfPaymentLessons,
} from "../_shared/pricing.ts";
import {
  computeCoursePlan,
  computeCoursePlanPreferred,
  candidateStartMinutes,
  validateConsecutiveRule,
  validateLearnerWideConsecutive,
  minutesToTime,
  type InstructorLike,
  type ScheduleBlock,
} from "../_shared/availability.ts";
import { instructorCalendarBlocks } from "../_shared/instructorCalendar.ts";
import { assertInstructorLessonsAvailable } from "../_shared/instructorUnavailabilityGuard.ts";
import { singleInstructorForSlots } from "../_shared/planEdit.ts";
import {
  validateCompleteSchedule,
  validateReservationBatch,
} from "../_shared/scheduling.ts";
import { toOneRow } from "../_shared/embed.ts";
import {
  licenceRequirementsFromAddons,
  mergeLearnerFlags,
  phoneVariants,
  pickLearnerMatch,
  rtoOnlyEnrollmentRow,
} from "../_shared/webRecords.ts";
import { captureLead } from "../_shared/funnelEvents.ts";
import { licenceTypeFromQualification } from "../_shared/licenceFlow.ts";
import { learnerLessonDatesFit } from "../_shared/learnerLessonSpacing.ts";
import { assertVerifiedFunnelContact, contactOtpEnabled } from "../_shared/funnelContactOtp.ts";
import { assertNoCallbackLock, hasCallbackLock, CALLBACK_REQUESTED_MESSAGE } from "../_shared/callbackLock.ts";
import { assertLeadHasNoFunnelPurchase, assertNoFunnelPurchase } from "../_shared/funnelPurchase.ts";
import { normalizeTwoWheelerAnswer } from "../_shared/twoWheelerAnswer.ts";
import { readClassSchedulerSettings, windowDaysForHeldPlan } from "../_shared/classSchedulerFunnel.ts";
import {
  PRICING_EXPERIMENT_SETTING_KEY,
  readPricingExperimentConfig,
  resolvePricingAccess,
} from "../_shared/priceGate.ts";
import {
  addDaysISO,
  dateToWeekdayLower,
  istTodayISO,
  isValidDateISO,
  isValidTime,
  normalizePhone,
  normalizeName,
  isValidEmail,
  timeToMinutes,
} from "../_shared/validation.ts";

const TWO_WHEELER_STATES = ["none", "ll_only", "active_dl"] as const;

interface CustomerInput {
  name?: string;
  email?: string;
  phone?: string;
  city?: string;
  area?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
}

interface SlotInput {
  date?: string;
  start?: string;
}

interface CreateBookingRequest {
  idempotencyKey?: string;
  /** "Do you have a 2W LL/DL?" (+ "same state?"): { has, sameState }. A 2W fact, never mixed into the 4W fields. */
  twoWheelerAnswer?: unknown;
  areaId?: string;
  courseId?: string;
  // What the customer is buying: classes_only | course_rto (default) | rto_only.
  // rto_only -> RTO paperwork only (no course, no schedules, no enrollment).
  caseType?: string;
  /** New service-selection flow: what the customer needs and the licence they hold. Verified and priced server-side. */
  qualification?: unknown;
  /** "learner_v3": the learner's onboarding preferences the held plan was built from (kept on the booking). */
  learnerPrefs?: unknown;
  /** Optional RTO services the customer picked (service codes). Mandatory ones are added by the server. */
  rtoSelected?: unknown;
  /** Book class slots even though the customer holds no 4W DL (set by the server for every journey with classes). */
  scheduleNow?: boolean;
  customer?: CustomerInput;
  has_a_DL?: boolean;
  /** Phase 2 gated pricing: the funnel session and its unlock proof. */
  client_session_id?: string;
  price_unlock_proof?: string;
  supports_price_gate?: boolean;
  twoWheelerLicenseState?: string | null;
  // "Is your 2W licence from Karnataka?" — only asked of learners without a
  // 4W licence who hold a 2W LL/DL. False folds into
  // Learner.address_change_required (address/licence migration needed).
  kaLicence?: boolean | null;
  addonIds?: string[];
  femaleInstructorPreference?: boolean;
  installmentMode?: string;
  firstSlot?: SlotInput;
  selectedSlots?: SlotInput[];
  // Final edited plan from the page-2 "change slot" flow: the server
  // re-validates these exact slots against fresh live availability and treats
  // them as the definitive schedule to reserve.
  slots?: Array<{ date?: string; start_time?: string; end_time?: string }>;
  gateway?: string;
  // Learner's checkout location (authoritative when given).
  latitude?: unknown;
  longitude?: unknown;
  locationName?: string;
  // Funnel session id (uuid4) supplied by the website, and the last-touch
  // attribution. Both are optional: instrumentation must never block a booking.
  client_session_id?: string | null;
  attribution?: Record<string, unknown> | null;
  // Phase 3 soft hold: the group id returned by get-booking-slots (softHold).
  softHoldGroup?: string | null;
  // Preferred slots flow: start date and ranked preferred times (1-3)
  startDate?: string;
  preferredTimes?: string[];
  /** "class_v2": book exactly the plan the class scheduler held (see get-booking-slots). */
  scheduler?: string;
}

function toMinutes(time: string): number {
  return timeToMinutes(time);
}

function parseInstructors(rows: Record<string, unknown>[] | null): InstructorLike[] {
  return (rows || []).map((r) => ({
    id: String(r.id_instructor),
    name: r.name == null ? null : String(r.name), // TEMP-TEST (instructor name in slots)
    areas: (r.areas as string[] | null) || [],
    radiusKm: r.radius == null ? null : Number(r.radius),
    lat: r.latitude == null ? null : Number(r.latitude),
    lng: r.longitude == null ? null : Number(r.longitude),
    gender: r.gender == null ? null : String(r.gender),
    status: r.status == null ? null : String(r.status),
    enabled: r.enabled == null ? null : Boolean(r.enabled),
    unavailability: instructorCalendarBlocks(r),
  }));
}

interface RefreshState {
  instructors: InstructorLike[];
  blocks: ScheduleBlock[];
}

async function loadRefreshState(
  client: ReturnType<typeof serviceClient>,
  dateStarts: string[],
  ownSessionId: string | null = null,
): Promise<RefreshState> {
  // Throws on a PostgREST error - a failed select used to resolve to an empty
  // roster, which looks identical to "no instructor is available".
  const instructorRows = await fetchInstructorRoster(client);

  const dateFrom = dateStarts[0];
  const dateTo = dateStarts[dateStarts.length - 1];

  const scheduleRows = await fetchAllScheduleWindow(client, dateFrom, dateTo);
  // Other customers' live soft holds are busy time. The caller's own holds are
  // left out so the plan it re-computes is the same plan it held.
  const liveHolds = await fetchLiveSoftHolds(client, dateFrom, dateTo, ownSessionId);

  return {
    instructors: parseInstructors(instructorRows as Record<string, unknown>[] | null),
    blocks: [...(scheduleRows || []).map((r) => ({
      instructorId: String(r.instructor_id),
      date: String(r.date),
      startMinute: toMinutes(String(r.start_time)),
      endMinute: toMinutes(String(r.end_time)),
      status: String(r.status),
      bookingCreatedAt: (r.booking as { created_at?: string } | null)?.created_at ?? null,
      ownerBookingId: r.booking_id == null ? null : String(r.booking_id),
    })), ...softHoldsToBlocks(liveHolds)],
  };
}

/** The learner's own answer about a four-wheeler licence, from the service selection (null when none was asked). */
function fourWheelerLicenceStatus(q: { licences?: Record<string, { status?: string } | undefined> } | null | undefined): "dl" | "ll" | "none" | null {
  const s = q?.licences?.["4W"]?.status;
  return s === "dl" || s === "ll" || s === "none" ? s : null;
}

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  // Rows this request creates. Everything before the booking insert is pure
  // validation (no writes); anything that fails after it must be undone here,
  // because prod has no scheduled janitor to clean up a half-written request.
  let writtenBookingId: string | null = null;
  let writtenEnrollmentId: string | null = null;
  // Set only when THIS request inserted the learner (an existing learner is
  // updated in place and must never be removed). A failure after the upsert —
  // e.g. a plan that cannot be completed from the requested preferences — would
  // otherwise leave an orphan Learner row behind forever.
  let createdLearnerId: string | null = null;

  try {
    const client = serviceClient();

    const { data: settingRow } = await client
      .from("app_settings")
      .select("value")
      .eq("key", "booking_flow")
      .maybeSingle();
    const config = readBookingFlowConfig(settingRow?.value);

    if (!config.enabled) {
      throw new BookingError(
        422,
        "booking_disabled",
        "Online booking is not available right now.",
      );
    }

    const body = (await req.json()) as CreateBookingRequest;

    // ---------------------------------------------------------------------------
    // 0. Service selection (Classes only / Classes + RTO / RTO only). When the request carries a qualification the
    // SERVER decides the licence facts, the case type, the mandatory services and every price; whatever the browser
    // sent for those is overwritten. Requests without one take the original path unchanged.
    // ---------------------------------------------------------------------------
    const websitePricing = await loadWebsiteCataloguePricing(client, { origin: req.headers.get("origin"), pilotOrigins: Deno.env.get(WEBSITE_PRICING_PILOT_ENV) });
    let rtoPlan: { q: Qualification; lines: RtoLine[]; caseType: string } | null = null;
    const twoWheelerAnswer = normalizeTwoWheelerAnswer(body.twoWheelerAnswer);
    if (!twoWheelerAnswer.ok) throw new BookingError(422, "validation_error", twoWheelerAnswer.message);
    if (body.qualification !== undefined && body.qualification !== null) {
      const q = normalizeQualification(body.qualification);
      if (!q.ok) throw new BookingError(422, q.code, q.message);
      if (q.value.licences["4W"]?.status === "none" && twoWheelerAnswer.value &&
          twoWheelerAnswer.value.has && twoWheelerAnswer.value.sameState !== true) {
        throw new BookingError(422, "callback_required", "Please request a Sales callback to continue.");
      }
      const { rows, rules } = await loadRtoCatalogue(client, websitePricing);
      const picks = Array.isArray(body.rtoSelected) ? body.rtoSelected.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
      const resolved = resolveRto(q.value, picks, rows, rules);
      const ok = validateSelection(resolved);
      if (!ok.ok) throw new BookingError(422, ok.code, ok.message);
      const legacy = legacyLicenceFields(q.value);
      const derivedCase = caseTypeFor(q.value, resolved);
      body.has_a_DL = legacy.has_a_DL;
      body.twoWheelerLicenseState = legacy.twoWheelerLicenseState;
      body.kaLicence = legacy.kaLicence;
      body.caseType = derivedCase;
      // No licence = no classes yet: the learner's licence is made first (LL -> DL pipeline), then classes are scheduled.
      body.scheduleNow = schedulesClassesNow(q.value);
      if (!includesClasses(q.value)) body.courseId = undefined;
      rtoPlan = { q: q.value, lines: resolved.lines, caseType: derivedCase };
    }
    // Class slots are booked for anyone whose journey includes classes (the learner's own licence facts stay truthful).
    const wantsSlots = Boolean(body.has_a_DL || (rtoPlan !== null && body.scheduleNow === true));

    // ---------------------------------------------------------------------------
    // 1. Request sanity
    // ---------------------------------------------------------------------------
    const idempotencyKey =
      typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw new BookingError(
        422,
        "validation_error",
        "A valid idempotency key is required.",
      );
    }

    if (body.gateway && body.gateway !== config.gateway) {
      throw new BookingError(
        422,
        "gateway_unsupported",
        `Only ${config.gateway} is supported for online payment right now.`,
      );
    }

    if (typeof body.has_a_DL !== "boolean") {
      throw new BookingError(
        422,
        "validation_error",
        "Missing learner licence status.",
      );
    }

    // Phase 2 gated pricing. The booking response carries the amount, so a
    // session the gate applies to that has not captured a lead may not
    // create a booking. This is a no-op while app_settings.pricing_experiment is
    // disabled (the default), so the existing booking flow is unchanged.
    {
      const { data: experimentRow } = await client
        .from("app_settings")
        .select("value")
        .eq("key", PRICING_EXPERIMENT_SETTING_KEY)
        .maybeSingle();
      const experiment = readPricingExperimentConfig(experimentRow?.value);
      if (experiment.enabled) {
        const access = await resolvePricingAccess(client as never, {
          config: experiment,
          clientSessionId: body.client_session_id,
          unlockProof: body.price_unlock_proof,
          secret: Deno.env.get("PRICE_UNLOCK_SECRET") ?? null,
          clientSupportsGate: body.supports_price_gate,
        });
        if (access.locked) {
          throw new BookingError(
            403,
            "price_locked",
            "Unlock course pricing to continue.",
          );
        }
      }
    }

    const twoWheelerState = body.twoWheelerLicenseState == null
      ? null
      : String(body.twoWheelerLicenseState).trim();
    if (twoWheelerState && !(TWO_WHEELER_STATES as readonly string[]).includes(twoWheelerState)) {
      throw new BookingError(
        422,
        "validation_error",
        "Invalid two-wheeler licence state.",
      );
    }

    // "Is your 2W licence from Karnataka?" is only asked of learners
    // without a 4W DL who hold a 2W LL/DL. Any other combination stores null.
    const has2W = twoWheelerState === "ll_only" || twoWheelerState === "active_dl";
    const kaLicence = !body.has_a_DL && has2W
      ? typeof body.kaLicence === "boolean"
        ? body.kaLicence
        : (() => {
            throw new BookingError(
              422,
              "validation_error",
              "Please tell us where your 2-wheeler licence was issued.",
            );
          })()
      : null;

    // Case type: classes_only (driving only), course_rto (driving + RTO
    // paperwork, the original behaviour), rto_only (RTO paperwork only — no
    // course, no schedule, no enrollment). Missing caseType falls back to
    // course_rto when a course is supplied, else rto_only.
    const CASE_TYPES = ["classes_only", "course_rto", "rto_only"] as const;
    const bodyCaseType =
      typeof body.caseType === "string" ? body.caseType.trim() : "";
    if (bodyCaseType && !(CASE_TYPES as readonly string[]).includes(bodyCaseType)) {
      throw new BookingError(422, "validation_error", "Invalid booking case type.");
    }
    const caseType = bodyCaseType || (body.courseId ? "course_rto" : "rto_only");
    const isRtoOnly = caseType === "rto_only";
    const isClassesOnly = caseType === "classes_only";

    // ---------------------------------------------------------------------------
    // 2. Idempotency replay
    // ---------------------------------------------------------------------------
    const { data: existingBooking } = await client
      .from("booking")
      .select("*")
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();

    if (existingBooking) {
      const status = String(existingBooking.status);
      if (status === "created" || status === "payment_completed" || status === "confirmed") {
        const heldRows = await fetchHeldSlots(client, String(existingBooking.id), status === "confirmed");
        console.log("create-booking: replay", { idempotencyKey, status });
        return jsonResponse({
          replay: true,
          status,
          bookingId: existingBooking.id,
          learnerId: existingBooking.learner_id,
          caseType: existingBooking.case_type,
          courseId: existingBooking.course_id,
          courseName: existingBooking.course_name,
          amounts: {
            base: Number(existingBooking.base_amount),
            addons: Number(existingBooking.addons_amount),
            discount: Number(existingBooking.discount_amount),
            total: Number(existingBooking.total_amount),
          },
          installment: {
            mode: existingBooking.installment_mode,
            installment1: Number(existingBooking.installment1_amount),
            installment2: Number(existingBooking.installment2_amount),
          },
          hasReservedSlots: heldRows.length > 0,
          heldSlots: heldRows,
          totalLessons: heldRows.length,
          schedulingMode:
            status === "confirmed"
              ? (Array.isArray(existingBooking.selected_slots) &&
                  existingBooking.selected_slots.length > 0
                  ? "direct"
                  : "assign_later")
              : heldRows.length > 0
                ? "direct"
                : "created",
        });
      }
      if (status === "conflict") {
        throw new BookingError(
          409,
          "slot_conflict",
          "Your previous attempt hit a slot conflict. Please pick a new first-lesson time and try again.",
        );
      }
      throw new BookingError(
        422,
        status === "failed" ? "payment_failed" : "booking_abandoned",
        "This booking attempt cannot continue. Please start a fresh booking.",
      );
    }

    // ---------------------------------------------------------------------------
    // 2b. Soft hold (Phase 3). When the customer held a plan on the schedule
    // step, the hold must still be live and belong to THIS session. Checked before
    // any write; the plan is matched to it further down.
    // ---------------------------------------------------------------------------
    // The learner's own preferences (start date, comfortable windows, two-hour days): checked and remembered.
    let learnerPrefs: LearnerPrefs | null = null;
    if (wantsSlots && body.scheduler === "learner_v3" && body.learnerPrefs !== undefined && body.learnerPrefs !== null) {
      const parsedPrefs = normalizeLearnerPrefs(body.learnerPrefs, "0000-01-01");
      if (!parsedPrefs.ok) throw new BookingError(422, "validation_error", parsedPrefs.message);
      learnerPrefs = parsedPrefs.value;
    }
    // Both schedulers ("class_v2" and the learner-preference "learner_v3") hold a whole plan that is booked as held.
    const isClassScheduler = body.scheduler === "class_v2" || body.scheduler === "learner_v3";
    // Class scheduler (v2) settings: kill switch and how far a held plan may run past the date picker.
    let schedulerSettings = readClassSchedulerSettings(null, config.booking_days_ahead);
    if (isClassScheduler) {
      const { data: schedulerSetting } = await client
        .from("app_settings")
        .select("value")
        .eq("key", "class_scheduler")
        .maybeSingle();
      schedulerSettings = readClassSchedulerSettings(schedulerSetting?.value, config.booking_days_ahead);
      // A held learner_v3 plan may run up to two months past a start date that is itself up to 90 days away.
      if (body.scheduler === "learner_v3") schedulerSettings = { ...schedulerSettings, horizonDays: Math.max(schedulerSettings.horizonDays, LEARNER_HORIZON_DAYS) };
    }
    let softHoldContext: { holdGroup: string; sessionId: string; lessons: SoftHoldRow[] } | null = null;
    if (body.softHoldGroup !== undefined && body.softHoldGroup !== null && body.softHoldGroup !== "") {
      const holdGroup = String(body.softHoldGroup);
      const sessionId = body.client_session_id ?? null;
      if (!isUuid(holdGroup)) {
        throw new BookingError(422, "validation_error", "Your held lesson times are invalid. Please pick your times again.");
      }
      if (!isUuid(sessionId)) {
        throw new BookingError(409, "hold_invalid", "We couldn't find your held lesson times. Please pick your times again.");
      }
      const holdRows = await fetchHoldRows(client, holdGroup, sessionId);
      const holdCheck = checkHoldForConversion(holdRows, { holdGroup, sessionId, now: new Date() });
      if (!holdCheck.ok) {
        throw new BookingError(409, holdCheck.code, holdCheck.message);
      }
      // The hold must belong to the lead this session is on now. A lead change
      // since the hold (e.g. re-captured under other details) invalidates it.
      const currentLeadId = await resolveSessionLead(client, sessionId);
      if (!holdBelongsToLead(holdCheck.lessons, currentLeadId)) {
        throw new BookingError(
          409,
          "hold_invalid",
          "These lesson times were held for different details. Please pick your times again.",
        );
      }
      if (body.scheduler === "learner_v3" && !learnerLessonDatesFit(holdCheck.lessons.map(l => l.date))) {
        throw new BookingError(409, "hold_invalid",
          "Please choose a new plan with one lesson a day and at most one day off between lessons.");
      }
      softHoldContext = { holdGroup, sessionId, lessons: holdCheck.lessons };
    }

    // ---------------------------------------------------------------------------
    // 3. Customer + area
    // ---------------------------------------------------------------------------
    const customer = body.customer ?? ({} as CustomerInput);

    const name = normalizeName(customer.name);
    if (!name) {
      throw new BookingError(422, "validation_error", "Please enter your full name.");
    }

    const phone = normalizePhone(customer.phone);
    await assertNoFunnelPurchase(client, phone);
    await assertNoCallbackLock(client, phone);
    if (isUuid(body.client_session_id) && !wantsSlots) {
      const session = await client.from("lead_sessions").select("lead_id").eq("client_session_id", body.client_session_id).maybeSingle();
      if (session.error) throw session.error;
      if (session.data?.lead_id) {
        await assertLeadHasNoFunnelPurchase(client, session.data.lead_id);
        if (await hasCallbackLock(client, session.data.lead_id)) throw new BookingError(409, "callback_already_requested", CALLBACK_REQUESTED_MESSAGE);
      }
    }
    if (!phone) {
      throw new BookingError(422, "validation_error", "Please enter a valid 10-digit phone number.");
    }

    const email = typeof customer.email === "string" ? customer.email.trim() : "";
    if (contactOtpEnabled(settingRow?.value, req.headers.get("origin"), Deno.env.get("FUNNEL_CONTACT_OTP_PILOT_ORIGINS"))) {
      await assertVerifiedFunnelContact(client, key => Deno.env.get(key), body.client_session_id, "phone", phone);
    }
    if (!email) {
      throw new BookingError(
        422,
        "validation_error",
        "Please enter your email address — it is required for your booking.",
      );
    }
    if (!isValidEmail(email)) {
      throw new BookingError(422, "validation_error", "Please enter a valid email address.");
    }

    let lat: number | null = null;
    let lng: number | null = null;
    if (customer.lat != null || customer.lng != null) {
      lat = Number(customer.lat);
      lng = Number(customer.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new BookingError(422, "validation_error", "Invalid pickup location coordinates.");
      }
    }

    // Learner's checkout location (top-level latitude/longitude). When given it
    // is authoritative: the service area is re-derived from the DB
    // (non-rough zone polygon only) and must agree with the client's areaId.
    const hasLocLat = body.latitude !== undefined && body.latitude !== null && body.latitude !== "";
    const hasLocLng = body.longitude !== undefined && body.longitude !== null && body.longitude !== "";
    const locationName =
      typeof body.locationName === "string" && body.locationName.trim()
        ? body.locationName.trim()
        : null;
    if (hasLocLat !== hasLocLng) {
      throw new BookingError(
        422,
        "validation_error",
        "Both latitude and longitude are required.",
      );
    }
    let locLat: number | null = null;
    let locLng: number | null = null;
    if (hasLocLat) {
      locLat = Number(body.latitude);
      locLng = Number(body.longitude);
      if (
        !Number.isFinite(locLat) || !Number.isFinite(locLng) ||
        Math.abs(locLat) > 90 || Math.abs(locLng) > 180
      ) {
        throw new BookingError(422, "validation_error", "Invalid learner coordinates.");
      }
    }

    // Area resolution: authoritative location path OR client-supplied areaId.
    let area: { id: string | null; name: string } | null = null;
    let locationEligibleInstructors: InstructorLike[] | null = null;
    if (rtoPlan && isRtoOnly && locLat == null && !body.areaId) {
      // RTO services only: no instructor, no slot and no class booking, so no location is needed (the booking row
      // still records that none was given).
      area = { id: null, name: "RTO services (no location)" };
    } else if (locLat != null && locLng != null) {
      const [zones, activeAreas, instructorRows] = await Promise.all([
        fetchServiceZones(client),
        fetchActiveAreas(client),
        // Throws on a PostgREST error instead of resolving to an empty roster.
        fetchInstructorRoster(client),
      ]);
      const result = resolveServiceability({
        lat: locLat,
        lng: locLng,
        zones,
        instructors: parseInstructors(instructorRows as Record<string, unknown>[] | null),
        areas: activeAreas,
        fallbackLabel: locationName,
      });
      // The no-car-licence funnel uses the reservation deposit when coverage is pending, for either licence option.
      // Keep the existing behavior for older callers that do not send the two-wheeler answer.
      const whiteZoneOnly =
        (!result.serviceable || !result.areaLabel) &&
        body.has_a_DL === false &&
        !wantsSlots &&
        (!twoWheelerAnswer.value || rtoPlan?.q.licences["4W"]?.status !== "none") &&
        (await whiteZoneVerdict(client, locLat, locLng)) === true;
      if (whiteZoneOnly) {
        area = { id: null, name: (locationName && String(locationName).trim()) || "Activation zone" };
        locationEligibleInstructors = [];
      } else if (!result.serviceable || !result.areaLabel) {
        throw new BookingError(
          422,
          "location_not_serviceable",
          "We can't book this course at that location yet. Try another nearby location or get in touch.",
        );
      }
      if (!whiteZoneOnly && body.areaId && result.areaId && String(body.areaId) !== result.areaId) {
        throw new BookingError(
          422,
          "location_area_mismatch",
          "The selected area doesn't match your location. Please re-check your area or location.",
        );
      }
      if (!whiteZoneOnly) {
        area = { id: result.areaId, name: result.areaLabel as string };
        locationEligibleInstructors = result.eligibleInstructors;
      }
    } else {
      const { data: areaRow } = await client
        .from("Serviceable_Areas")
        .select("id, name")
        .eq("id", body.areaId ?? "")
        .eq("active", true)
        .maybeSingle();
      if (!areaRow) {
        throw new BookingError(
          422,
          "validation_error",
          "Missing learner location.",
        );
      }
      area = { id: String(areaRow.id), name: String(areaRow.name) };
    }
    const resolvedArea = area!;

    // The area is trusted from the dropdown (Serviceable_Areas); matching
    // instructors are resolved from the Instructor.areas array by the
    // availability engine, so no pincode verification is needed.

    // ---------------------------------------------------------------------------
    // 4. Course (not required for rto_only bookings)
    // ---------------------------------------------------------------------------
    let courseId: string | null = null;
    let courseName: string | null = null;
    let coursePrice = 0;
    let courseDuration = 0;
    let courseTotalLessons = 0;

    if (!isRtoOnly) {
      const { data: course } = await client
        .from("Courses")
        .select("id, name, duration, total_lessons, price")
        .eq("id", body.courseId ?? "")
        .or("enabled.is.null,enabled.eq.true")
        .maybeSingle();
      if (!course) {
        throw new BookingError(404, "course_not_found", "This course is not available.");
      }
      courseId = String(course.id);
      courseName = String(course.name);
      coursePrice = websiteCoursePrice(websitePricing, course);
      courseDuration = Number(course.duration);
      courseTotalLessons = Number(course.total_lessons);
      if (!Number.isFinite(coursePrice) || coursePrice < 0) {
        throw new BookingError(
          422,
          "course_not_configured",
          "This course doesn't have its price configured yet.",
        );
      }
      if (!Number.isInteger(courseDuration) || courseDuration < 1) {
        throw new BookingError(
          422,
          "course_not_configured",
          "This course doesn't have its duration configured yet.",
        );
      }
      if (!Number.isInteger(courseTotalLessons) || courseTotalLessons < 1) {
        throw new BookingError(
          422,
          "course_not_configured",
          "This course doesn't have its lesson count configured yet.",
        );
      }
    }

    // ---------------------------------------------------------------------------
    // 5. Add-ons (+ "included in course" handling, e.g. RTO Assistance)
    // ---------------------------------------------------------------------------
    // With a qualification the add-ons are exactly the server's lines (a service already included in a bundle is not bought twice).
    const addonIds = rtoPlan
      ? rtoPlan.lines.filter((l) => !l.includedIn).map((l) => l.addonId)
      : Array.isArray(body.addonIds)
        ? [...new Set(body.addonIds.map((a) => String(a)))]
        : [];
    let addons: Array<{ id: string; code: string; name: string; price: number }> = [];
    let includedAddonIds = new Set<string>();
    const RTO_CODE_PREFIX = "rto_";

    if (rtoPlan) {
      addons = rtoPlan.lines.filter((l) => !l.includedIn).map((l) => ({ id: l.addonId, code: l.code, name: l.name, price: l.price }));
    } else if (addonIds.length > 0) {
      const { data: addonRows } = await client
        .from("booking_addons")
        .select("id, code, name, price")
        .eq("active", true)
        .in("id", addonIds);
      if (!addonRows || addonRows.length !== addonIds.length) {
        throw new BookingError(422, "addon_not_found", "One or more selected add-ons are not available.");
      }
      const addonById = new Map(addonRows.map((a) => [String(a.id), a]));
      addons = addonIds.map((id) => ({
        id,
        code: String(addonById.get(id)!.code),
        name: String(addonById.get(id)!.name),
        price: websiteAddonPrice(websitePricing, addonById.get(id)!) || 0,
      }));
    }

    // Case-type integrity: RTO paperwork can only be purchased with course_rto
    // (optional) or rto_only (required, at least one). classes_only is driving
    // classes only — never RTO paperwork. These guards run even when NO addon
    // was selected so rto_only can never proceed without a service.
    const rtoAddons = addons.filter((a) => a.code.startsWith(RTO_CODE_PREFIX));
    if (isRtoOnly && rtoAddons.length === 0) {
      throw new BookingError(
        422,
        "rto_service_required",
        "Please choose at least one RTO service to continue.",
      );
    }
    if (isClassesOnly && rtoAddons.length > 0) {
      throw new BookingError(
        422,
        "dependencies_do_not_match",
        "RTO services can't be added to a classes-only booking. Pick 'Classes + RTO' instead.",
      );
    }

    if (!isRtoOnly && courseId && addons.length > 0) {
      const { data: includedRows } = await client
        .from("course_addons")
        .select("addon_id")
        .eq("course_id", courseId)
        .eq("included", true)
        .in("addon_id", addonIds);
      includedAddonIds = new Set((includedRows || []).map((r) => String(r.addon_id)));
    }

    const purchasedAddons = addons.filter((a) => !includedAddonIds.has(a.id));

    // ---------------------------------------------------------------------------
    // 6. Pricing (server-computed, nothing trusted from the client)
    // ---------------------------------------------------------------------------
    const amounts = computeBookingAmounts(
      coursePrice,
      purchasedAddons.map((a) => a.price),
      0,
    );

    const installment = bookingInstallment(amounts.totalPaise, body.installmentMode, config.installment_modes, isRtoOnly || isFullPaymentOnlyCourse(courseName));

    // ---------------------------------------------------------------------------
    // 7. Learner upsert (phone is the identity)
    // ---------------------------------------------------------------------------
    // An explicit final plan (page-2 "change slot" flow). When present the
    // server re-validates these EXACT slots against fresh live availability and
    // reserves them as-is; otherwise the whole plan is derived from firstSlot.
    const explicitSlots =
      Array.isArray(body.slots) && body.slots.length > 0
        ? body.slots.filter((s) => s && typeof s === "object")
        : [];
    const userSelectedSlots = explicitSlots.map((s) => ({
      date: String((s.date as string | undefined) ?? ""),
      start_time: String((s.start_time as string | undefined) ?? ""),
      end_time: String((s.end_time as string | undefined) ?? ""),
    }));
    const hasExplicitSlots = userSelectedSlots.length > 0;

    const firstSlotRaw: SlotInput | undefined = hasExplicitSlots
      ? { date: userSelectedSlots[0].date, start: userSelectedSlots[0].start_time }
      : Array.isArray(body.selectedSlots) && body.selectedSlots.length > 0
        ? body.selectedSlots[0]
        : body.firstSlot;
    const usingPreferredTimes =
      wantsSlots &&
      !isRtoOnly &&
      body.startDate &&
      Array.isArray(body.preferredTimes) &&
      body.preferredTimes.length > 0;

    const learnerWillSelfSchedule =
      !isRtoOnly && Boolean(wantsSlots && ((firstSlotRaw ?? hasExplicitSlots) || usingPreferredTimes));

    // Validate the picked first lesson BEFORE any write. These checks need only
    // the request + config, so a bad slot must never leave a Learner / booking /
    // enrollment row behind (no scheduled janitor runs in prod to tidy them up).
    if (wantsSlots && !isRtoOnly && !usingPreferredTimes) {
      if (!firstSlotRaw || !isValidDateISO(String(firstSlotRaw.date)) || !isValidTime(String(firstSlotRaw.start))) {
        throw new BookingError(422, "validation_error", "Pick a first-lesson time to continue.");
      }
      if (courseTotalLessons > config.max_slots_per_booking) {
        throw new BookingError(
          422,
          "validation_error",
          `This course needs ${courseTotalLessons} lessons which is more than the maximum of ${config.max_slots_per_booking} per booking.`,
        );
      }
      const preTomorrow = addDaysISO(istTodayISO(), 1);
      // A held class-scheduler plan may run past the customer's date picker, up to the scheduler's horizon.
      const preWindowDays =
        isClassScheduler && schedulerSettings.enabled && softHoldContext
          ? schedulerSettings.horizonDays
          : config.booking_days_ahead;
      const preLast = addDaysISO(preTomorrow, preWindowDays - 1);
      const preGrid = new Set(candidateStartMinutes(config));
      const preDate = String(firstSlotRaw.date);
      if (preDate < preTomorrow || preDate > preLast || !preGrid.has(timeToMinutes(String(firstSlotRaw.start)))) {
        throw new BookingError(422, "validation_error", "The picked first lesson is outside the bookable range.");
      }

      // Explicit edited plan (page-2 "change slot"): validate shape/count/grid/
      // window BEFORE any write so a bad payload never leaves an orphan booking.
      if (hasExplicitSlots) {
        if (userSelectedSlots.length !== courseTotalLessons) {
          throw new BookingError(
            422,
            "validation_error",
            `This course needs exactly ${courseTotalLessons} lessons. Please go back and adjust the schedule.`,
          );
        }
        for (const s of userSelectedSlots) {
          if (
            !isValidDateISO(s.date) ||
            !isValidTime(s.start_time) ||
            !isValidTime(s.end_time) ||
            timeToMinutes(s.end_time) <= timeToMinutes(s.start_time)
          ) {
            throw new BookingError(
              422,
              "validation_error",
              "One of the picked lesson times is invalid. Please refresh the schedule and try again.",
            );
          }
          const gridStart = timeToMinutes(s.start_time);
          if (s.date < preTomorrow || s.date > preLast || !preGrid.has(gridStart)) {
            throw new BookingError(
              422,
              "validation_error",
              "One of the picked lessons is outside the bookable range. Please refresh the schedule and try again.",
            );
          }
        }
      }
    }

    const learnerFields = {
      name: name as string,
      ...(email ? { email } : {}),
      city: typeof customer.city === "string" && customer.city.trim() ? customer.city.trim() : undefined,
      area: String(resolvedArea.name),
      ...(typeof customer.address === "string" && customer.address.trim()
        ? { pick_up_location: customer.address.trim() }
        : {}),
      ...(lat != null && lng != null ? { address_lat: lat, address_lng: lng } : {}),
      has_a_DL: body.has_a_DL,
      two_wheeler_license_state: twoWheelerState,
      has_two_wheeler_license:
        twoWheelerState === "active_dl" || twoWheelerState === "ll_only",
      ...(kaLicence == null ? {} : { two_wheeler_licence_in_ka: kaLicence }),
      address_change_required: kaLicence === false,
      LL_received: twoWheelerState === "ll_only",
      needs_scheduling: !learnerWillSelfSchedule,
    };

    // Ops handover: the same number is stored as 10 digits, 91XXXXXXXXXX and
    // +91XXXXXXXXXX. Look across all three so a returning customer is never
    // duplicated (Ops cannot merge or delete learners).
    const { data: matchRows, error: matchError } = await client
      .from("Learner")
      .select("id, phone, created_at, has_a_DL, LL_received, address_change_required, has_two_wheeler_license, two_wheeler_license_state, two_wheeler_licence_in_ka")
      .in("phone", phoneVariants(phone))
      .order("created_at", { ascending: false })
      .limit(20);
    if (matchError) throw matchError;
    const existingLearner = pickLearnerMatch(matchRows ?? [], phone) as
      | ({ id: string } & Record<string, unknown>)
      | null;
    if ((matchRows ?? []).length > 1) {
      console.warn("create-booking: several learners share this phone; attaching to one", {
        count: (matchRows ?? []).length,
        learnerId: existingLearner?.id,
      });
    }

    let learnerId: string;
    if (existingLearner) {
      learnerId = String(existingLearner.id);
      // A returning customer's licence flags are only ever upgraded.
      const mergedFields = mergeLearnerFlags(existingLearner, learnerFields);
      const { error: learnerUpdateError } = await client
        .from("Learner")
        .update(mergedFields)
        .eq("id", learnerId);
      if (learnerUpdateError) throw learnerUpdateError;
    } else {
      const { data: createdLearner, error: learnerCreateError } = await client
        .from("Learner")
        .insert([{ ...learnerFields, phone, email: email || null, onboarding_completed: false }])
        .select("id")
        .single();
      if (learnerCreateError) throw learnerCreateError;
      learnerId = String(createdLearner.id);
      createdLearnerId = learnerId;
    }

    // ---------------------------------------------------------------------------
    // 8. Already fully paid this course? (not applicable to rto_only)
    // ---------------------------------------------------------------------------
    if (!isRtoOnly) {
      const { data: fullPaid } = await client
        .from("enrollment")
        .select("id")
        .eq("learner_id", learnerId)
        .eq("course_id", courseId)
        .eq("payment_status", "full_paid")
        .maybeSingle();
      if (fullPaid) {
        throw new BookingError(
          422,
          "course_already_owned",
          "This course is already fully paid. You can purchase top-up lessons instead.",
        );
      }
    }

    // ---------------------------------------------------------------------------
    // 9. Booking row (snapshot) — idempotent insert with conflict handling (R11)
    // ---------------------------------------------------------------------------
    let bookingId: string;
    try {
      const { data: bookingRow, error: bookingError } = await client
        .from("booking")
        .insert([
          {
            idempotency_key: idempotencyKey,
            learner_id: learnerId,
            area_id: resolvedArea.id,
            area_name: String(resolvedArea.name),
            case_type: caseType,
            ...(locLat != null && locLng != null
              ? { latitude: locLat, longitude: locLng, location_name: locationName }
              : {}),
            ...(isRtoOnly
              ? { course_id: null, course_name: null, course_price: 0 }
              : { course_id: courseId, course_name: courseName, course_price: coursePrice }),
            has_a_DL: body.has_a_DL,
            ...(rtoPlan && !isRtoOnly && licenceTypeFromQualification(rtoPlan.q) ? { licence_type: licenceTypeFromQualification(rtoPlan.q) } : {}),
            ...(twoWheelerAnswer.value ? { two_wheeler_answer: twoWheelerAnswer.value } : {}),
            two_wheeler_license_state: twoWheelerState,
            two_wheeler_licence_in_ka: kaLicence,
            female_instructor_preference: Boolean(body.femaleInstructorPreference),
            base_amount: amounts.base,
            addons_amount: amounts.addons,
            discount_amount: amounts.discount,
            total_amount: amounts.total,
            installment_mode: installment.installmentMode,
            installment1_amount: installment.installment1,
            installment2_amount: installment.installment2,
            gateway: config.gateway,
            selected_slots: [],
            status: "created",
            addon_ids: addonIds.length > 0 ? addonIds : null,
            ...(learnerPrefs ? { learner_preferences: learnerPrefs } : {}),
            ...(rtoPlan
              ? {
                  service_requirement: rtoPlan.q.service,
                  qualification: rtoPlan.q,
                  rto_lines: rtoPlan.lines.map((l) => ({ code: l.code, name: l.name, vehicle: l.vehicle, price: l.price, mandatory: l.mandatory, includedIn: l.includedIn })),
                }
              : {}),
          },
        ])
        .select("id")
        .single();
      if (bookingError) throw bookingError;
      bookingId = String(bookingRow.id);
      writtenBookingId = bookingId;
      // The learner app's onboarding asks for the same three things, so what they told us here pre-fills it.
      // (The 7x7 grid is NOT written to schedule_preferences: that table's presence tells the learner app the
      // onboarding is finished and would skip its pickup-location and licence steps.)
      if (learnerPrefs) {
        const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        const { error: prefError } = await client
          .from("Learner")
          .update({
            preferred_start_date: learnerPrefs.startDate,
            prefers_two_hour_classes: learnerPrefs.twoHourDays.length > 0,
            // Monday first, like the learner app's day buttons ("Mon, Wed").
            two_hour_days: learnerPrefs.twoHourDays.length > 0 ? [1, 2, 3, 4, 5, 6, 0].filter((d) => learnerPrefs!.twoHourDays.includes(d)).map((d) => SHORT[d]).join(", ") : null,
          })
          .eq("id", learnerId);
        if (prefError) console.error("create-booking: learner preference update failed", prefError.message);
      }
    } catch (e: unknown) {
      // Unique violation on idempotency_key → fetch existing and replay
      const isUniqueViolation =
        e && typeof e === "object" && "code" in e && e.code === "23505";
      if (isUniqueViolation) {
        const { data: existingBooking } = await client
          .from("booking")
          .select("*")
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();
        if (existingBooking) {
          const status = String(existingBooking.status);
          const heldRows = await fetchHeldSlots(client, String(existingBooking.id), status === "confirmed");
          console.log("create-booking: replay (race)", { idempotencyKey, status });
          return jsonResponse({
            replay: true,
            status,
            bookingId: existingBooking.id,
            learnerId: existingBooking.learner_id,
            caseType: existingBooking.case_type,
            courseId: existingBooking.course_id,
            courseName: existingBooking.course_name,
            amounts: {
              base: Number(existingBooking.base_amount),
              addons: Number(existingBooking.addons_amount),
              discount: Number(existingBooking.discount_amount),
              total: Number(existingBooking.total_amount),
            },
            installment: {
              mode: existingBooking.installment_mode,
              installment1: Number(existingBooking.installment1_amount),
              installment2: Number(existingBooking.installment2_amount),
            },
            hasReservedSlots: heldRows.length > 0,
            heldSlots: heldRows,
            totalLessons: heldRows.length,
            schedulingMode:
              status === "confirmed"
                ? (Array.isArray(existingBooking.selected_slots) &&
                    existingBooking.selected_slots.length > 0
                    ? "direct"
                    : "assign_later")
                : heldRows.length > 0
                  ? "direct"
                  : "created",
          });
        }
      }
      throw e;
    }

    // ---------------------------------------------------------------------------
    // 10. Enrollment (reused by the existing create-razorpay-order). Skipped for
    //     rto_only — RTO paperwork has no course/enrollment, only a booking.
    // ---------------------------------------------------------------------------
    let enrollmentId: string | null = null;
    if (!isRtoOnly) {
      // Map the booking case type to the webapp enrolment vocabulary so the
      // learner app can route the post-booking document journey. The learner
      // webapp reads enrolment.case_type via useLearnerServiceEnrollment, whose
      // CHECK constraint allows only classes_only | rto_only | lessons_with_rto.
      const enrollmentCaseType = isClassesOnly ? "classes_only" : "lessons_with_rto";
      const { data: enrollmentRow, error: enrollmentError } = await client
        .from("enrollment")
        .insert([
          {
            learner_id: learnerId,
            course_id: courseId,
            case_type: enrollmentCaseType,
            // Tag funnel-created enrollments so the learner webapp can scope its
            // post-booking document-upload nudge to funnel-originated learners
            // and never nag pre-existing/admin-created ones (migration
            // 20261012120000_enrollment_funnel_source.sql).
            acquired_via_funnel: true,
            // The 4-wheeler licence the learner said they hold (dl | ll | none). The learner app picks step 3 of the funnel
            // onboarding from it (upload DL / upload LL / fill the LL application); NULL = the old behaviour (has_a_DL).
            ...(fourWheelerLicenceStatus(rtoPlan?.q) ? { funnel_licence_status: fourWheelerLicenceStatus(rtoPlan?.q) } : {}),
            // Same licence-requirement fields Learner Management stores for a
            // Sales-sold "RTO + classes" enrollment (derived from the add-ons).
            ...(licenceRequirementsFromAddons(addons.map((a) => a.code)) ?? {}),
            payment_id: null,
            status: "pending",
            payment_status: "pending",
            installment_mode: installment.installmentMode,
            installment1_amount: installment.installment1,
            installment2_amount: installment.installment2,
            amount: Math.round(amounts.total),
            unlocked_lessons:
              installment.installmentMode === "first_half"
                ? getHalfPaymentLessons(courseDuration)
                : [],
            progress: { type: "course", total_hours: courseDuration },
          },
        ])
        .select("id")
        .single();
      if (enrollmentError) throw enrollmentError;
      enrollmentId = String(enrollmentRow.id);
      writtenEnrollmentId = enrollmentId;
    }

    // A licence-only purchase has no course, but Sales' "Licence service" tab
    // still gives it an enrollment (case_type 'rto_only') - that is the row
    // Payment Tracker, the payment page and Learner Management read. Create the
    // same row so a website licence purchase is not invisible to them.
    if (isRtoOnly) {
      const { data: licenceRow, error: licenceError } = await client
        .from("enrollment")
        .insert([
          rtoOnlyEnrollmentRow({
            learnerId,
            amount: amounts.total,
            installment1: installment.installment1,
            installment2: installment.installment2,
            codes: addons.map((a) => a.code),
          }),
        ])
        .select("id")
        .single();
      if (licenceError) throw licenceError;
      writtenEnrollmentId = String(licenceRow.id);
      // Not assigned to enrollmentId: enrollment_addons snapshots stay a
      // course-only concept (unchanged behaviour).
    }

    // ---------------------------------------------------------------------------
    // 11. Purchased add-on snapshots
    // ---------------------------------------------------------------------------
    if (writtenEnrollmentId) {
      const { error: linkError } = await client.from("booking")
        .update({ payment_enrollment_id: writtenEnrollmentId }).eq("id", bookingId);
      if (linkError) throw linkError;
    }
    if (enrollmentId && purchasedAddons.length > 0) {
      const { error: addonError } = await client.from("enrollment_addons").insert(
        purchasedAddons.map((a) => ({
          enrollment_id: enrollmentId,
          addon_id: a.id,
          name_snapshot: a.name,
          price_snapshot: a.price,
        })),
      );
      if (addonError) throw addonError;
    }

    // ---------------------------------------------------------------------------
    // 12. Full-course plan + atomic reservation (licensed learners only).
    //     Default: the customer only picks the FIRST lesson; the engine derives
    //     the rest of the course for the SAME hidden instructor. When the page-2
    //     "change slot" flow sent an explicit `slots` array, the server instead
    //     re-validates THOSE exact slots against fresh live availability (one
    //     instructor must be free for every slot, consecutive rule, grid +
    //     window) and reserves them as-is. Both paths end in the same
    //     reserve_booking_slots RPC — advisory lock + exclusion constraint are
    //     the concurrency / double-booking backstop.
    // ---------------------------------------------------------------------------
    let reserved = 0;
    let heldSlots: Array<{ lesson: number; scheduleId: number; date: string; start_time: string; end_time: string; instructorName?: string | null }> = [];
    const finalSelectedSlots: Array<{ lesson: number; date: string; start_time: string; end_time: string }> = [];

    if (wantsSlots && !isRtoOnly) {
      // Preferred-times requests deliberately carry no single first lesson: the
      // engine derives one from the ranked preferences in branch C below. Only
      // the explicit-first-slot / edited-plan paths need `firstSlotRaw` here.
      if (!usingPreferredTimes) {
        if (!firstSlotRaw || !isValidDateISO(String(firstSlotRaw.date)) || !isValidTime(String(firstSlotRaw.start))) {
          throw new BookingError(
            422,
            "validation_error",
            "Pick a first-lesson time to continue.",
          );
        }
      }

      if (courseTotalLessons > config.max_slots_per_booking) {
        throw new BookingError(
          422,
          "validation_error",
          `This course needs ${courseTotalLessons} lessons which is more than the maximum of ${config.max_slots_per_booking} per booking.`,
        );
      }

      const todayIso = istTodayISO();
      const tomorrowIso = addDaysISO(todayIso, 1);
      const dateFrom = tomorrowIso;
      const dateTo = addDaysISO(tomorrowIso, config.booking_days_ahead - 1);
      const slotDuration = config.slotDurationMinutes;

      const firstDate = firstSlotRaw ? String(firstSlotRaw.date) : "";
      const firstStart = firstSlotRaw ? String(firstSlotRaw.start) : "";
      const gridStarts = new Set(candidateStartMinutes(config).map((m) => m));
      // Class scheduler (v2): the held plan may run past the customer's date picker (the scheduler reads up to
      // class_scheduler.horizon_days). The booking window stretches to cover exactly the held lessons, never
      // beyond that horizon. Every other request keeps the picker window.
      let windowDays = config.booking_days_ahead;
      if (isClassScheduler && schedulerSettings.enabled && softHoldContext) {
        const held = windowDaysForHeldPlan({
          dateFrom,
          dateTo,
          bookingDaysAhead: config.booking_days_ahead,
          horizonDays: schedulerSettings.horizonDays,
          heldDates: softHoldContext.lessons.map((r) => String(r.date)),
        });
        if (!held.ok) {
          throw new BookingError(
            409,
            "slot_conflict",
            "Your held schedule is outside the bookable range. Please go back and pick your times again.",
          );
        }
        windowDays = held.days;
      }
      // Resolve the held window BEFORE checking the first lesson: the scheduler
      // can hold its first available lesson beyond the ordinary picker window.
      // Requests without a validated scheduler hold retain the normal limit.
      // The preferred-times branch validates its own start date below.
      if (!usingPreferredTimes) {
        const startMinutes = timeToMinutes(firstStart);
        const firstLessonDateTo = addDaysISO(dateFrom, windowDays - 1);
        if (firstDate < tomorrowIso || firstDate > firstLessonDateTo || !gridStarts.has(startMinutes)) {
          throw new BookingError(
            422,
            "validation_error",
            "The picked first lesson is outside the bookable range.",
          );
        }
      }
      const dateStarts: string[] = [];
      for (let i = 0; i < windowDays; i++) dateStarts.push(addDaysISO(dateFrom, i));
      const { instructors, blocks } = await loadRefreshState(
        client,
        dateStarts,
        isUuid(body.client_session_id) ? body.client_session_id : null,
      );
      // Location mode: scope the engine to the polygon-eligible instructors
      // derived at reservation time (same set the slots grid used).
      const planInstructors = locationEligibleInstructors ?? instructors;

      const engineInput = {
        instructors: planInstructors,
        learnerArea: String(resolvedArea.name),
        learner:
          locLat != null && locLng != null
            ? { lat: locLat, lng: locLng }
            : (lat != null && lng != null ? { lat, lng } : null),
        blocks,
        dates: dateStarts,
        slotConfig: {
          slotStart: config.slotStart,
          slotEnd: config.slotEnd,
          gridMinutes: config.gridMinutes,
          slotDurationMinutes: slotDuration,
        },
        femalePreference: Boolean(body.femaleInstructorPreference),
        femaleMode: config.female_instructor_mode,
        holdMinutes: config.hold_minutes,
        gapMinutes: config.instructor_gap_minutes,
      };

      let planLessons: Array<{ lesson: number; date: string; day: string; start_time: string; end_time: string }> = [];
      let slotsToReserve: Array<{ date: string; start_time: string; end_time: string; instructor_id: string }> = [];

      // Class scheduler (v2): the held plan IS the schedule. The scheduler chose the instructor and the
      // lessons and held them in one step, so nothing is re-planned here. Every check below (complete
      // course, one instructor, reservation batch, learner-wide rule, the reservation RPC, hold
      // conflicts) still runs on these lessons. The old website never sends `scheduler`.
      const useClassScheduler = isClassScheduler && schedulerSettings.enabled;

      if (useClassScheduler) {
        if (!softHoldContext) {
          throw new BookingError(
            409,
            "hold_invalid",
            "Your lesson times are no longer held. Please go back and pick your times again.",
          );
        }
        const heldRows = [...softHoldContext.lessons].sort((a, b) => a.lesson - b.lesson);
        const heldInstructor = String(heldRows[0]?.instructor_id ?? "");
        if (
          heldRows.length !== courseTotalLessons ||
          !heldInstructor ||
          heldRows.some((r) => String(r.instructor_id) !== heldInstructor)
        ) {
          throw new BookingError(
            409,
            "slot_conflict",
            "Your held schedule is incomplete. Please go back and pick your times again.",
          );
        }
        planLessons = heldRows.map((r, i) => ({
          lesson: i + 1,
          date: String(r.date),
          day: dateToWeekdayLower(String(r.date)),
          start_time: String(r.start_time).slice(0, 5),
          end_time: String(r.end_time).slice(0, 5),
        }));
        const heldRuleError = validateConsecutiveRule(planLessons);
        if (heldRuleError) {
          throw new BookingError(
            409,
            "slot_conflict",
            `The held schedule violates the booking rules (${heldRuleError}). Please pick your times again.`,
          );
        }
        slotsToReserve = planLessons.map((l) => ({
          date: l.date,
          start_time: l.start_time,
          end_time: l.end_time,
          instructor_id: heldInstructor,
        }));
      } else if (hasExplicitSlots) {
        // Page-2 "change slot" flow: the customer edited the preview plan.
        // Shape/count/grid/window were validated BEFORE any write; here we
        // re-verify against FRESH live availability that exactly ONE eligible
        // instructor is free for every submitted slot (no double-booking, no
        // overlap). The reserve RPC below stays as the atomic backstop.
        if (userSelectedSlots.length !== courseTotalLessons) {
          throw new BookingError(
            422,
            "validation_error",
            `This course needs exactly ${courseTotalLessons} lessons. Please refresh the schedule and try again.`,
          );
        }
        const instructorId = singleInstructorForSlots(engineInput, userSelectedSlots, courseTotalLessons);
        if (!instructorId) {
          throw new BookingError(
            409,
            "slot_conflict",
            "One of the lesson times you picked is no longer free. Please go back and adjust the schedule.",
          );
        }
        planLessons = userSelectedSlots.map((s, i) => ({
          lesson: i + 1,
          date: s.date,
          day: dateToWeekdayLower(s.date),
          start_time: s.start_time,
          end_time: s.end_time,
        }));
        slotsToReserve = userSelectedSlots.map((s) => ({
          date: s.date,
          start_time: s.start_time,
          end_time: s.end_time,
          instructor_id: instructorId,
        }));
      } else if (body.startDate && Array.isArray(body.preferredTimes) && body.preferredTimes.length > 0) {
        const preferredStartDate = String(body.startDate);
        if (!isValidDateISO(preferredStartDate)) {
          throw new BookingError(422, "validation_error", "The picked start date is invalid.");
        }
        if (body.preferredTimes.length > 3) {
          throw new BookingError(422, "validation_error", "Pick between 1 and 3 preferred times.");
        }
        const preferredMinutes: number[] = [];
        for (const t of body.preferredTimes) {
          if (!isValidTime(String(t))) {
            throw new BookingError(422, "validation_error", "One of the preferred times is invalid.");
          }
          const m = timeToMinutes(String(t));
          if (!gridStarts.has(m)) {
            throw new BookingError(422, "validation_error", "One of the preferred times is outside the bookable grid.");
          }
          preferredMinutes.push(m);
        }
        if (new Set(preferredMinutes).size !== preferredMinutes.length) {
          throw new BookingError(422, "validation_error", "Preferred times must be distinct.");
        }
        if (preferredStartDate < dateFrom || preferredStartDate > dateTo) {
          throw new BookingError(422, "validation_error", "The picked start date is outside the bookable range.");
        }

        const plan = computeCoursePlanPreferred(
          engineInput,
          preferredStartDate,
          preferredMinutes,
          courseTotalLessons,
        );

        if (!plan.ok || !plan.lessons || plan.lessons.length !== courseTotalLessons) {
          throw new BookingError(
            409,
            "slot_conflict",
            `The selected start date and preferred times can't form a full ${courseTotalLessons}-lesson schedule anymore. Please go back and adjust your preferences.`,
          );
        }

        const ruleError = validateConsecutiveRule(plan.lessons);
        if (ruleError) {
          throw new BookingError(
            409,
            "slot_conflict",
            `The generated schedule violates the booking rules (${ruleError}). Please pick different preferences.`,
          );
        }

        planLessons = plan.lessons;
        slotsToReserve = plan.lessons.map((l) => ({
          date: l.date,
          start_time: l.start_time,
          end_time: l.end_time,
          instructor_id: plan.instructorId!,
        }));
      } else {
        const plan = computeCoursePlan(
          engineInput,
          { date: firstDate, start: firstStart },
          courseTotalLessons,
        );

        if (!plan.ok || !plan.lessons || plan.lessons.length !== courseTotalLessons) {
          throw new BookingError(
            409,
            "slot_conflict",
            `The first-lesson time you picked can't form a full ${courseTotalLessons}-lesson schedule anymore. Please go back and pick another time.`,
          );
        }

        // Consecutive-slot rule defense: the server plan must never carry more
        // than 2 same-day lessons or a discontinuous same-day pair.
        const ruleError = validateConsecutiveRule(plan.lessons);
        if (ruleError) {
          throw new BookingError(
            409,
            "slot_conflict",
            `The generated schedule violates the booking rules (${ruleError}). Please pick another first-lesson time.`,
          );
        }

        planLessons = plan.lessons;
        slotsToReserve = plan.lessons.map((l) => ({
          date: l.date,
          start_time: l.start_time,
          end_time: l.end_time,
          instructor_id: plan.instructorId!,
        }));
      }

      // -----------------------------------------------------------------------
      // E — defence in depth on the EXACT payload the reservation RPC receives,
      // whichever plan source produced it (edited slots, the 3 preferred times,
      // or the legacy first-picked slot). A reservation is only allowed when the
      // course is COMPLETE and resolves to exactly ONE instructor; anything else
      // is refused BEFORE any write, so nobody can ever be charged for a partial
      // or instructor-mixed course.
      // -----------------------------------------------------------------------
      {
        if (softHoldContext) {
          // The plan being paid for must be exactly the plan the customer held.
          assertHoldMatchesPlan(
            softHoldContext.lessons,
            planLessons,
            slotsToReserve[0]?.instructor_id ?? null,
          );
        }
        if (body.scheduler === "learner_v3" && !learnerLessonDatesFit(slotsToReserve.map(l => l.date))) {
          throw new BookingError(409, "hold_invalid",
            "Please choose a new plan with one lesson a day and at most one day off between lessons.");
        }
        const completeCheck = validateCompleteSchedule({
          lessons: planLessons,
          totalLessons: courseTotalLessons,
          instructorId: slotsToReserve[0]?.instructor_id ?? null,
          lessonInstructorIds: slotsToReserve.map((s) => s.instructor_id),
          durationMinutes: slotDuration,
          windowDates: dateStarts,
        });
        const batchCheck = validateReservationBatch(slotsToReserve, courseTotalLessons);
        if (!completeCheck.complete || !batchCheck.ok) {
          throw new BookingError(
            409,
            "slot_conflict",
            `This schedule can't be confirmed as a complete ${courseTotalLessons}-lesson course. Please go back and pick again.`,
            { violations: [...new Set([...completeCheck.violations, ...batchCheck.violations])] },
          );
        }
      }

      // Learner-WIDE per-day rule (mirrors confirm_booking_slots v2). The
      // reserve RPC's consecutive scan is booking-scoped, but confirm-booking's
      // is learner-wide; without this guard a learner could reserve AND PAY for
      // a lesson that confirm later cancels money-safe (e.g. a Demo at 06:30
      // next to the same learner's tentative 12:00 lesson that day). Expired
      // pending holds are ignored (the engine treats them as free as well).
      {
        const { data: otherRows, error: otherError } = await client
          .from("Schedule")
          .select("date, start_time, end_time, status, booking:booking_id(created_at, hold_started_at)")
          .eq("learner_id", learnerId)
          .in("status", ["pending_payment", "booked", "tentative"]);
        if (otherError) throw otherError;
        const holdMs = config.hold_minutes * 60_000;
        const liveExisting = (otherRows ?? [])
          .filter((r) => {
            if (r.status !== "pending_payment") return true;
            const parent = toOneRow(r.booking as { created_at?: string; hold_started_at?: string | null } | { created_at?: string; hold_started_at?: string | null }[] | null);
            const startedAt = parent?.hold_started_at || parent?.created_at;
            const createdAt = startedAt ? Date.parse(startedAt) : NaN;
            return Number.isFinite(createdAt) && createdAt + holdMs > Date.now();
          })
          .map((r) => ({
            date: String(r.date),
            start_time: String(r.start_time),
            end_time: String(r.end_time),
          }));
        const learnerRuleError = validateLearnerWideConsecutive(
          liveExisting,
          slotsToReserve.map((s) => ({
            date: s.date,
            start_time: s.start_time,
            end_time: s.end_time,
          })),
        );
        if (learnerRuleError) {
          throw new BookingError(
            409,
            "slot_conflict",
            `These lessons clash with lessons you already have booked (${learnerRuleError}). Please pick a different day or time.`,
          );
        }
      }

      await assertInstructorLessonsAvailable(client, slotsToReserve,
        "Your instructor is no longer available for one of these lessons. Please go back and pick a new schedule.");
      const { data: rpcResult, error: rpcError } = await client.rpc("reserve_booking_slots", {
        p_booking_id: bookingId,
        p_learner_id: learnerId,
        p_course_id: courseId,
        p_slots: slotsToReserve,
      });

      if (rpcError) throw rpcError;
      const rpcOut = (rpcResult ?? {}) as { ok?: boolean; error?: string; reserved?: number };
      if (!rpcOut.ok) {
        // One instructor per learner per course: the learner already has a paid / active instructor for this course.
        if (rpcOut.error === "already_assigned") {
          throw new BookingError(
            409,
            "already_assigned",
            "You already have an instructor for this course. Please contact us if you'd like to change it.",
          );
        }
        throw new BookingError(
          409,
          "slot_conflict",
          rpcOut.error === "slot_conflict"
            ? "One of the lessons for this schedule was just taken by someone else. Please go back and pick a new time."
            : "We couldn't reserve your lessons right now. Please try again.",
        );
      }
      reserved = Number(rpcOut.reserved) || planLessons.length;

      // Phase 3: the reservation above does not read soft holds. A hold of another
      // customer that still overlaps these lessons was therefore placed after our
      // availability check and before the reservation. That hold came first, so back
      // off: the throw rolls back this request's rows (discardFailedBooking) and the
      // customer is asked to pick again. The holder's own hold is excluded by session.
      {
        const reservedDates = slotsToReserve.map((s) => s.date).sort();
        const foreignHolds = await fetchLiveSoftHolds(
          client,
          reservedDates[0],
          reservedDates[reservedDates.length - 1],
          isUuid(body.client_session_id) ? body.client_session_id : null,
        );
        if (findHoldConflicts(slotsToReserve, foreignHolds, config.instructor_gap_minutes).length > 0) {
          throw new BookingError(
            409,
            "slot_conflict",
            "One of the lesson times was just taken by another customer. Please go back and pick a new time.",
          );
        }
      }

      for (const l of planLessons) {
        finalSelectedSlots.push({
          lesson: l.lesson,
          date: l.date,
          start_time: l.start_time,
          end_time: l.end_time,
        });
      }

      const heldRows = await fetchHeldSlots(client, bookingId, false);
      heldSlots = heldRows.map((r) => ({
        lesson: r.lesson,
        scheduleId: r.scheduleId,
        date: r.date,
        start_time: r.start_time,
        end_time: r.end_time,
        // TEMP-TEST (instructor name in slots)
        instructorName: r.instructorName ?? null,
      }));

      const { error: selectUpdateError } = await client
        .from("booking")
        .update({ selected_slots: finalSelectedSlots })
        .eq("id", bookingId);
      if (selectUpdateError) throw selectUpdateError;

      // The Schedule rows now exist, so the soft hold has done its job. Mark it
      // converted and drop any other hold this session still has. Best-effort: the
      // lessons are already reserved and the hold expires on its own regardless.
      if (softHoldContext) {
        try {
          await markHoldConverted(client, softHoldContext.holdGroup, softHoldContext.sessionId, bookingId);
          await releaseOtherSoftHolds(client, softHoldContext.sessionId, softHoldContext.holdGroup);
        } catch (holdError) {
          console.error(
            "create-booking: soft hold conversion failed",
            holdError instanceof Error ? holdError.message : String(holdError),
          );
        }
      }
    } else {
      // Non-licensed learner: no slot reservation; admin schedules later.
      reserved = 0;
    }

    console.log("create-booking: created", {
      bookingId,
      learnerId,
      enrollmentId,
      courseId,
      total: amounts.total,
      reserved,
      totalLessons: courseTotalLessons,
    });

    // --- funnel instrumentation (never fatal) ------------------------------
    // The booking flow is a lead capture: the customer has now handed over a
    // name, a phone number and an e-mail, and the backend has confirmed the
    // write. The `lead_captured` event is therefore emitted HERE — after the
    // booking/enrollment rows exist, never before, and never by the browser.
    try {
      const dlStatus = body.has_a_DL === true
        ? "has_dl"
        : twoWheelerState === "ll_only"
          ? "two_wheeler_ll_only"
          : twoWheelerState === "active_dl"
            ? "two_wheeler_active_dl"
            : "no_dl";
      await captureLead(client as never, {
        phone,
        name,
        email: email || null,
        locality:
          typeof customer.city === "string" && customer.city.trim()
            ? customer.city.trim()
            : null,
        area: String(resolvedArea.name),
        source: "booking_flow",
        serviceInterest: isRtoOnly ? "rto_paperwork" : courseName,
        leadSource: null,
        clientSessionId: body.client_session_id ?? null,
        blockedReason: null,
        dlStatus,
        areaId: resolvedArea.id ? String(resolvedArea.id) : null,
        state: null,
        marketingConsent: null,
        attribution: body.attribution ?? null,
        pagePath: null,
        userAgent: req.headers.get("user-agent"),
      });
    } catch (error) {
      console.error(
        "create-booking: funnel_capture_failed",
        error instanceof Error ? error.message : String(error),
      );
    }

    return jsonResponse({
      bookingId,
      learnerId,
      enrollmentId,
      courseId,
      courseName,
      caseType,
      amounts: {
        base: amounts.base,
        addons: amounts.addons,
        discount: amounts.discount,
        total: amounts.total,
      },
      installment: {
        mode: installment.installmentMode,
        installment1: installment.installment1,
        installment2: installment.installment2,
      },
      hasReservedSlots: reserved > 0,
      reserved,
      heldSlots,
      totalLessons: isRtoOnly ? 0 : courseTotalLessons,
      schedulingMode: reserved > 0 ? "direct" : "assign_later",
      gateway: config.gateway,
      customer: { name, email, phone },
    });
  } catch (error) {
    // Undo every row this request wrote before reporting the failure. Skipped
    // for pre-validation errors (nothing written) and for the idempotent replay
    // path (that returns early — the winning request owns those rows).
    if (writtenBookingId || writtenEnrollmentId || createdLearnerId) {
      await discardFailedBooking(writtenBookingId, writtenEnrollmentId, createdLearnerId);
    }
    return errorResponse(error);
  }
});

/**
 * Undo every row a failed create-booking wrote (booking, its pending holds, the
 * pending enrollment and its add-ons) so a rejected/failed request leaves the
 * database exactly as it found it.
 *
 * Order matters and is driven by the real FK rules:
 *  - `Schedule.booking_id -> booking.id` is ON DELETE **SET NULL**, so deleting
 *    the booking first would orphan the holds. An unlinked `pending_payment` row
 *    is invisible to `_expire_stale_booking_holds` (which requires a booking) and
 *    would block that instructor's slot forever — hence rows go first.
 *  - Only this booking's *held* rows are removed; `booked` lessons are never
 *    touched, so a failed follow-up call can never damage confirmed lessons.
 *  - `enrollment_addons.enrollment_id` cascades, and `Schedule.enrollment_id` /
 *    `booking.learner_id` are SET NULL / CASCADE, so the enrollment can go next.
 *  - `booking_addons` is the *catalogue* (it has no booking_id) and is never
 *    written here, so it is deliberately not deleted from.
 */
async function discardFailedBooking(
  bookingId: string | null,
  enrollmentId: string | null,
  createdLearnerId: string | null = null,
): Promise<void> {
  try {
    const client = serviceClient();
    if (bookingId) {
      await client
        .from("Schedule")
        .delete()
        .eq("booking_id", bookingId)
        .eq("status", "pending_payment");
    }
    if (enrollmentId) {
      await client.from("enrollment_addons").delete().eq("enrollment_id", enrollmentId);
      await client.from("enrollment").delete().eq("id", enrollmentId);
    }
    if (bookingId) {
      await client.from("booking").delete().eq("id", bookingId);
    }
    // A learner inserted by this request is only removed when nothing else
    // references it any more. Anything left over (or a failed count) keeps the
    // row — a stray learner is harmless, deleting a real one is not.
    if (createdLearnerId) {
      const [bookings, enrollments, schedules] = await Promise.all([
        client.from("booking").select("id", { count: "exact", head: true }).eq("learner_id", createdLearnerId),
        client.from("enrollment").select("id", { count: "exact", head: true }).eq("learner_id", createdLearnerId),
        client.from("Schedule").select("id", { count: "exact", head: true }).eq("learner_id", createdLearnerId),
      ]);
      const failed = bookings.error || enrollments.error || schedules.error;
      const references = (bookings.count ?? 0) + (enrollments.count ?? 0) + (schedules.count ?? 0);
      if (!failed && references === 0) {
        await client.from("Learner").delete().eq("id", createdLearnerId);
      }
    }
    console.warn("create-booking: rolled back rows for a failed request", {
      bookingId,
      enrollmentId,
      createdLearnerId,
    });
  } catch (cleanupError) {
    // Never mask the original failure — and never throw from the error path.
    console.error("create-booking: rollback of failed request failed", {
      bookingId,
      enrollmentId,
      error: String(cleanupError),
    });
  }
}

interface HeldSlotRow {
  lesson: number;
  scheduleId: number;
  date: string;
  start_time: string;
  end_time: string;
  instructorName?: string | null; // TEMP-TEST (instructor name in slots)
}

async function fetchHeldSlots(
  client: ReturnType<typeof serviceClient>,
  bookingId: string,
  confirmed: boolean,
): Promise<HeldSlotRow[]> {
  const uiFlags = await loadUiFlags(client);
  // Confirmed bookings hold post-payment lessons in 'tentative' (awaiting Ops
  // approval) or 'booked' (already approved); pre-confirm holds are
  // 'pending_payment'.
  const statusFilter = confirmed
    ? ["pending_payment", "tentative", "booked"]
    : ["pending_payment"];
  const { data: heldRows } = await client
    .from("Schedule")
    .select("id, date, start_time, end_time, instructor_id")
    .eq("booking_id", bookingId)
    .in("status", statusFilter)
    .order("id", { ascending: true });
  // TEMP-TEST (instructor name in slots) — one lookup for the held lessons'
  // instructor(s). REMOVE with the rest of the TEMP-TEST lines.
  const instructorIds = [
    ...new Set((heldRows || []).map((r) => String(r.instructor_id ?? "")).filter(Boolean)),
  ];
  const nameById = new Map<string, string>();
  if (instructorIds.length > 0) {
    const { data: instrRows } = await client
      .from("Instructor")
      .select("id_instructor, name")
      .in("id_instructor", instructorIds);
    for (const r of instrRows || []) {
      nameById.set(String(r.id_instructor), r.name == null ? "" : String(r.name));
    }
  }
  return (heldRows || []).map((r, i) => ({
    lesson: i + 1,
    scheduleId: Number(r.id),
    date: String(r.date),
    start_time: String(r.start_time),
    end_time: String(r.end_time),
    instructorName: nameIfShown(uiFlags, nameById.get(String(r.instructor_id ?? ""))),
  }));
}
