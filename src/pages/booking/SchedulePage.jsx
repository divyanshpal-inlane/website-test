import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, BadgeCheck, MapPin } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { clearBookingIdempotencyKey } from "../../hooks/useCreateBooking";
import { isStaleUnpaidBooking } from "../../utils/unpaidBooking";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { useBookingSlots } from "../../hooks/useBookingSlots";
import {
  captureFunnelEntry,
  SCHEDULER_VERSION,
  getBookingSlots,
  getDpConfig,
  getSoftHoldStatus,
  isLeadRequired,
  isSlotConflictCode,
  releaseSoftHold,
} from "../../services/bookingApi";
import { getBookingRules } from "../../services/bookingRules";
import { holdSentence } from "../../utils/holdSentence";
import { getFunnelSessionId, trackFunnelEvent } from "../../utils/funnelTracking";
import { bookingStep2Label, bookingStep2Headline } from "../../services/bookingSteps";
import BookingStepper from "../../components/booking/BookingStepper";
import InstructorPreference from "../../components/booking/InstructorPreference";
import LearnerOnboardingPreferences from "../../components/booking/LearnerOnboardingPreferences";
import { emptyLearnerPrefs, toLearnerPayload, validateLearnerPrefs } from "../../utils/learnerPreferences";
import CoursePlanList from "../../components/booking/CoursePlanList";
import CourseSelector from "../../components/booking/CourseSelector";
import RtoServicesSection from "../../components/booking/RtoServicesSection";
import PaymentSummary from "../../components/booking/PaymentSummary";
import { useRtoQuote } from "../../hooks/useRtoQuote";
import { buildQualification, includesClasses, needsLicenceFirst, needsLocationDeposit, qualificationComplete, usesSlots } from "../../utils/serviceSelection";
import BookingErrorNotice from "../../components/booking/BookingErrorNotice";
import HoldTimer from "../../components/booking/HoldTimer";
import LeadCaptureSheet from "../../components/booking/LeadCaptureSheet";
import LicenceServiceSection, { BUNDLE_CODE, LL_CODE } from "../../components/booking/LicenceServiceSection";
import { AVAILABLE_NOTE, customerSafeNotice } from "../../utils/availabilityScenario";
import { trackBack } from "../../utils/journeyEvents";
import { displayLocation } from "../../utils/locationLabel";
import { heldCarLicenceLabel, noLicenceReady } from "../../utils/licenceJourney";
import { LL_SELF_ARRANGE_ENABLED } from "../../config/journey";
import SalesCallbackCard from "../../components/booking/SalesCallbackCard";
import DpDialog from "../../components/booking/DpDialog";
import { formatINR } from "../../services/bookingApi";
import PreferredSlotCallback from "../../components/booking/PreferredSlotCallback";

// ---------------------------------------------------------------------------
// Step 2 — universal "Select Add-on" (+ "Select Slot" for 4W licence
// holders only), per the flow:
//   4W Yes -> Add-on -> Slot -> Payment
//   4W No  -> Add-on -> Payment   (no slot selection — a trainer is
//                                  assigned and lessons are scheduled after
//                                  payment, once the required licence/LL is
//                                  in place)
// ---------------------------------------------------------------------------
export default function SchedulePage() {
  const navigate = useNavigate();
  const { config, loading: configLoading } = useBookingConfig();
  const { form, setForm, setCustomer, bookingResult, setBookingResult } = useBooking();
  const location = useLocation();
  const notice = location.state?.notice;
  const [holdSheetOpen, setHoldSheetOpen] = useState(false);
  // One silent re-capture per attempt: when the server has lost the lead we already have the details for.
  const silentRecapture = useRef(false);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState(null);
  // "Change" on one lesson of the held plan: which lesson, the other free times for it, and their loading / error state.
  const [editingLesson, setEditingLesson] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [candidateError, setCandidateError] = useState(null);
  // Down payment popup: opened only when the server reports a genuine instructor shortage (the "dp" offer).
  const [dpOffer, setDpOffer] = useState(null);
  const [dpCfg, setDpCfg] = useState(null);

  // Journey: classes (course + instructor slots), RTO services, or both. RTO only never touches slots or holds.
  const wantsClasses = includesClasses(form);
  // Slots only when classes can be scheduled now: not RTO only, and not for someone with no licence yet.
  const direct = usesSlots(form);
  const licenceFirst = needsLicenceFirst(form);
  const rtoPicked = (form.rtoSelected || []).some((c) => c === LL_CODE || c === BUNDLE_CODE);
  // RTO + Class: the licence step is done by picking an RTO service, or by saying the customer will arrange their own LL.
  // "I'll get my own LL" is a callback, not a purchase: it never counts as a licence choice that unlocks Review & pay.
  const ownLlCallback = LL_SELF_ARRANGE_ENABLED && licenceFirst && form.arrangesOwnLL === true;
  const rtoChoiceMade = rtoPicked;
  // A licence choice changes the quote, not whether the pickup location requires a deposit.
  const shortageOnly = needsLocationDeposit(form);

  const hasInputs = qualificationComplete(form) && (!licenceFirst || noLicenceReady(form)) && (!wantsClasses || form.serviceable === true || form.inActivationZone === true);
  const qualification = buildQualification(form);

  // The server's quote: which RTO services apply, which are mandatory, and every price.
  const quoteCourseId = wantsClasses ? form.courseId || null : null;
  const { quote, loading: quoteLoading, error: quoteError, retry: retryQuote, readyQuote } = useRtoQuote({
    qualification: hasInputs ? qualification : null,
    selected: form.rtoSelected || [],
    courseId: quoteCourseId,
  });

  const rules = getBookingRules(config);

  // Sign-up comes first: without the entry details (name + phone) there is no zone check, so back to page 1.
  const signedUp = form.entrySession === getFunnelSessionId() &&
    (!rules.contactOtpEnabled || form.contactVerifiedSession === getFunnelSessionId());
  useEffect(() => {
    if (!configLoading && config && (!hasInputs || !signedUp)) {
      navigate("/book", { replace: true });
    }
  }, [configLoading, config, hasInputs, signedUp, navigate]);

  const { result, loading, error, refetch } = useBookingSlots({
    areaId: form.areaId,
    courseId: undefined, // learner_v3: nothing is picked from an availability grid any more
    has_a_DL: form.has_a_DL,
    scheduleNow: direct,
    femaleInstructorPreference: form.femalePreference,
    locationName: displayLocation(form),
    learnerLat: form.latitude,
    learnerLng: form.longitude,
  });

  // After a reload the held plan may already be gone (expired, or released by
  // another step). Ask the server before showing it as held.
  useEffect(() => {
    if (!form.softHold) return undefined;
    let cancelled = false;
    getSoftHoldStatus()
      .then((res) => {
        if (cancelled) return;
        const live = res?.softHold;
        if (!live || live.holdGroup !== form.softHold.holdGroup) {
          setForm({ softHold: null, planPreview: null });
          setPlanError("Your hold on those lessons has ended. Please pick your times again.");
        } else if (live.expiresAt !== form.softHold.expiresAt) {
          setForm({ softHold: { ...form.softHold, expiresAt: live.expiresAt } });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Runs once per mount: the hold is re-checked when the page is (re)opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    getDpConfig().then((cfg) => {
      if (!cancelled) setDpCfg(cfg);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // No 4W licence: 4W LL+DL is selected by default. The customer can take it off (a popup then offers 4W LL only, or bringing
  // their own LL), so "nothing chosen" only exists for an instant, before this runs.
  const bundleOffered = (quote?.offers || []).some((o) => o.code === BUNDLE_CODE);
  useEffect(() => {
    // "Bring my own LL" is coming soon: an old saved choice of it is dropped, so the default licence help is selected.
    if (licenceFirst && !LL_SELF_ARRANGE_ENABLED && form.arrangesOwnLL) setForm({ arrangesOwnLL: false });
    if (licenceFirst && bundleOffered && !rtoPicked && !form.arrangesOwnLL) setForm({ rtoSelected: [BUNDLE_CODE] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [licenceFirst, bundleOffered, rtoPicked, form.arrangesOwnLL]);

  // The quote is the truth: stale ticks are dropped, and the add-on ids the review step sends follow its lines.
  const quoteLineIds = (quote?.lines || []).filter((l) => !l.includedIn).map((l) => l.addonId).join(",");
  // Record the server quote the customer actually saw (course + licence services) so
  // Cratio gets the current pricing even for a lead that never pays. Deduped by signature.
  const rtoQuoteSignature = useRef("");
  useEffect(() => {
    if (!quote) return;
    const selectedKey = (form.rtoSelected || []).slice().sort().join(",") || (form.arrangesOwnLL ? "own_ll" : "none");
    const signature = `${selectedKey}|${quote.summary?.courseFee ?? ""}|${quote.summary?.rtoTotal ?? ""}|${quote.summary?.total ?? ""}`;
    if (rtoQuoteSignature.current === signature) return;
    rtoQuoteSignature.current = signature;
    void trackFunnelEvent("rto_services_changed", {
      service: form.service,
      rto_count: (form.rtoSelected || []).length,
      mandatory_count: (quote.lines || []).filter((l) => l.mandatory).length,
      course_price: Number(quote.summary?.courseFee) || 0,
      rto_total: Number(quote.summary?.rtoTotal) || 0,
      total: Number(quote.summary?.total) || 0,
    }, { target: selectedKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, form.rtoSelected, form.arrangesOwnLL, form.service]);

  useEffect(() => {
    if (!quote) return;
    const ids = quoteLineIds ? quoteLineIds.split(",") : [];
    const current = form.addonIds || [];
    if (ids.length !== current.length || ids.some((id) => !current.includes(id))) setForm({ addonIds: ids });
    const gone = new Set((quote.dropped || []).map((d) => d.key));
    const kept = (form.rtoSelected || []).filter((k) => !gone.has(k));
    if (kept.length !== (form.rtoSelected || []).length) setForm({ rtoSelected: kept });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote]);

  // The down payment is never shown while the customer browses courses and RTO services. It is offered when they press
  // "Continue to Review" (see goToReview). `shortfallDp` holds the offer when a schedule search could not fill the whole course.
  const [shortfallDp, setShortfallDp] = useState(null);
  const activeDpOffer = shortageOnly ? form.dpOffer : direct ? shortfallDp : null;
  const shortageDeposit = licenceFirst ? null : form.dpOffer?.amount;


  const femalePreferenceAvailable =
    result?.femaleInstructorAvailable === true &&
    (rules.femaleInstructorMode === "preference" || rules.femaleInstructorMode === "mandatory");

  const editRequestBase = () => ({
    areaId: form.areaId,
    courseId: form.courseId,
    has_a_DL: form.has_a_DL,
    scheduleNow: true,
    femaleInstructorPreference: Boolean(form.femalePreference),
    locationName: displayLocation(form),
    learnerLat: form.latitude,
    learnerLng: form.longitude,
  });

  // Phase 3: the held plan belongs to the selection it was made for. Any change
  // of date, times or instructor preference releases it.
  const releaseHeld = () => {
    const group = form.softHold?.holdGroup;
    if (group) releaseSoftHold(group).catch(() => {});
  };

  // A booking that was already made (but not paid) from the old plan must go too, or Review & pay shows the old lessons.
  const discardUnpaidBooking = () => {
    if (!isStaleUnpaidBooking(bookingResult)) return;
    setBookingResult(null);
    clearBookingIdempotencyKey();
  };

  // Changing the course invalidates any plan or hold made for the old one.
  const handleCourse = (course) => {
    if (String(course.id) === String(form.courseId)) return;
    releaseHeld();
    discardUnpaidBooking();
    setShortfallDp(null);
    setPlanError(null);
    setForm({
      courseId: course.id,
      courseName: course.name,
      coursePrice: course.price,
      course,
      startDate: null,
      preferredSlots: [],
      planPreview: null,
      softHold: null,
    });
    void trackFunnelEvent("course_selected", { course_id: String(course.id ?? ""), course_code: course.code == null ? null : String(course.code), course_price: Number(course.price) || 0 }, { target: String(course.id ?? "") });
  };

  // The learner's own preferences (start date, comfortable windows, two-hour days). Changing any of them drops the plan
  // that was built from the old ones.
  const changePrefs = (next) => {
    releaseHeld();
    discardUnpaidBooking();
    setShortfallDp(null);
    closeEdit();
    setPlanError(null);
    setForm({ learnerPrefs: next, startDate: next.startDate || null, planPreview: null, softHold: null });
  };

  const handleHoldExpired = () => {
    releaseHeld();
    setForm({ softHold: null, planPreview: null });
    setPlanError("Your hold on those lessons has ended. Please pick your times again.");
    refetch();
  };

  // Safety net: the entry gate on page 1 normally captures the lead. If the server still has no lead for this
  // session, capture it now (name + phone), then place the hold again.
  const handleHoldLeadSubmit = async (values) => {
    if (rules.contactOtpEnabled) {
      setHoldSheetOpen(false);
      setForm({ contactVerifiedSession: null });
      navigate("/book", { replace: true });
      return;
    }
    await captureFunnelEntry({ name: values.name, phone: values.phone });
    setCustomer({ name: values.name, phone: values.phone });
    setHoldSheetOpen(false);
    await buildSchedule();
  };

  const planRequest = (extra) => {
    const prefs = form.learnerPrefs || emptyLearnerPrefs();
    return {
      ...editRequestBase(),
      startDate: prefs.startDate,
      learnerPrefs: toLearnerPayload(prefs),
      softHold: true,
      scheduler: SCHEDULER_VERSION,
      ...extra,
    };
  };

  const closeEdit = () => {
    setEditingLesson(null);
    setCandidates([]);
    setCandidateError(null);
    setCandidateLoading(false);
  };

  // "Change" on a lesson: ask the server for the other free times of the same trainer for that lesson.
  const handleChangeLesson = async (lessonNo) => {
    const holdGroup = form.softHold?.holdGroup;
    if (!holdGroup) return;
    setEditingLesson(lessonNo);
    setCandidates([]);
    setCandidateError(null);
    setCandidateLoading(true);
    try {
      const data = await getBookingSlots(planRequest({ editLesson: lessonNo, holdGroup }));
      setCandidates(Array.isArray(data.planEdit?.slots) ? data.planEdit.slots : []);
    } catch (e) {
      setCandidateError({ code: e?.code, message: e?.message || "We couldn't load other times for this lesson. Please try again." });
    } finally {
      setCandidateLoading(false);
    }
  };

  // A time was picked: the server swaps it into the plan and holds the new plan (the old hold is replaced).
  const handlePickCandidate = async (lessonNo, slot) => {
    const holdGroup = form.softHold?.holdGroup;
    if (!holdGroup) return;
    setCandidateLoading(true);
    setCandidateError(null);
    try {
      const data = await getBookingSlots(planRequest({ editLesson: lessonNo, holdGroup, editDate: slot.date, editStart: slot.start }));
      const flags = new Map((data.scheduler?.classes || []).map((c) => [c.lesson, c]));
      setForm({
        planPreview: {
          ...data.plan,
          lessons: (data.plan?.lessons || []).map((l) => ({ ...l, breached: flags.get(l.lesson)?.breached === true, monthOffset: flags.get(l.lesson)?.monthOffset ?? 0 })),
          notice: null,
        },
        softHold: data.softHold || null,
      });
      discardUnpaidBooking();
      closeEdit();
    } catch (e) {
      setCandidateError({ code: e?.code, message: e?.message || "We couldn't change that lesson. Please pick another time." });
      // someone may have just taken it: show the fresh list
      if (isSlotConflictCode(e)) void handleChangeLesson(lessonNo);
      setCandidateLoading(false);
    }
  };

  const buildSchedule = async () => {
    closeEdit();
    discardUnpaidBooking();
    const prefs = form.learnerPrefs || emptyLearnerPrefs();
    const problem = validateLearnerPrefs(prefs);
    if (problem) {
      setPlanError(problem);
      return;
    }
    setPlanError(null);
    setShortfallDp(null);
    setPlanLoading(true);
    try {
      const data = await getBookingSlots({
        ...editRequestBase(),
        startDate: prefs.startDate,
        learnerPrefs: toLearnerPayload(prefs),
        softHold: true,
        scheduler: SCHEDULER_VERSION,
      });
      // Keep the scheduler's per-class flags and its notice (a fallback stage) with the plan.
      const flags = new Map((data.scheduler?.classes || []).map((c) => [c.lesson, c]));
      const planWithFlags = data.plan
        ? {
            ...data.plan,
            lessons: (data.plan.lessons || []).map((l) => ({
              ...l,
              breached: flags.get(l.lesson)?.breached === true,
              monthOffset: flags.get(l.lesson)?.monthOffset ?? 0,
            })),
            notice: data.plan.ok === true ? customerSafeNotice(data.message) : null,
          }
        : { ok: false, totalLessons: 0, lessons: [] };
      setForm({
        startDate: prefs.startDate || null,
        planPreview: planWithFlags,
        softHold: data.plan?.ok === true && data.softHold ? data.softHold : null,
      });
      if (data.dp && data.plan && data.plan.ok === false) {
        // The complete course could not be assigned: take the customer to the down payment (the popup, which leads to the final
        // payment page) instead of leaving them on a page where nothing happened. The note below stays if they close it.
        setPlanError(null);
        setShortfallDp(data.dp);
        setDpOffer(data.dp);
      } else if (data.plan && data.plan.ok === false) {
        // Tell the funnel record that no schedule could be offered (a lead for Sales: see supabase/functions/_shared/leadDraft.ts).
        const failure = typeof data.failureCode === "string" ? data.failureCode.toLowerCase() : "";
        const scenario = failure === "no_availability" ? "none" : failure === "insufficient_slots" || failure === "already_assigned" ? "slots_no_date" : null;
        if (scenario) void trackFunnelEvent("availability_problem", { page_key: "booking_schedule", scenario }, { target: scenario });
        // Carry the scheduler's reason code so the notice can explain it (see bookingErrorGuide).
        setPlanError({
          code: typeof data.failureCode === "string" ? data.failureCode.toLowerCase() : undefined,
          message:
            data.message ||
            "We couldn't fit a full schedule into those times. A different start date or a few more time options usually helps.",
        });
      } else if (data.plan?.ok === true && !data.softHold) {
        setForm({ planPreview: null });
        setPlanError("We couldn't hold these times. Please pick them again.");
      } else if (data.plan?.ok === true && Array.isArray(data.plan.lessons) && data.plan.lessons.length > 0) {
        setPlanError(null);
      } else {
        console.warn("[buildSchedule] Unexpected response shape:", {
          planOk: data.plan?.ok,
          planLessons: data.plan?.lessons,
          totalLessons: data.plan?.totalLessons,
          schedulingMode: data.schedulingMode,
        });
        setPlanError("Unexpected response from server. Please try again.");
      }
    } catch (e) {
      console.error("[buildSchedule] failed", e);
      if (isLeadRequired(e)) {
        setPlanError(null);
        setForm({ planPreview: null, softHold: null });
        // We already asked for the name and phone at sign-up. If the server has no lead for this session (e.g. it was
        // cleared, or the session changed), save the same details again quietly and retry: the customer is not asked twice.
        const known = form.customer || {};
        if (known.name && known.phone && !silentRecapture.current) {
          silentRecapture.current = true;
          try {
            await captureFunnelEntry({ name: known.name, phone: known.phone, email: known.email });
            setPlanLoading(false);
            await buildSchedule();
            return;
          } catch (recaptureError) {
            console.warn("[buildSchedule] silent re-capture failed", recaptureError);
          }
        }
        setHoldSheetOpen(true);
        return;
      }
      silentRecapture.current = false;
      setPlanError({ code: e?.code, message: e?.message || "Something went wrong while building your schedule. Please try again." });
      setForm({ planPreview: null, softHold: null });
      if (isSlotConflictCode(e)) refetch();
    } finally {
      setPlanLoading(false);
    }
  };

  const plan = form.planPreview;
  const softHold = form.softHold || null;
  const holdLive = Boolean(softHold && Date.parse(softHold.expiresAt) > Date.now());
  const planReady = Boolean(form.startDate) && plan?.ok && Array.isArray(plan.lessons) && plan.lessons.length > 0;

  // The funnel's two 4W services (LL, LL+DL) are ONE choice: picking one replaces the other. (A bundle already includes the LL,
  // so ticking both would silently keep only the bundle, which is what made the LL impossible to select.)
  const chooseRto = (code) => {
    // picking an RTO service means the customer is not arranging their own LL
    // (the recorded quote event follows from the refreshed server quote)
    setForm({ rtoSelected: [code], arrangesOwnLL: false });
  };
  // "Bring my own LL": no licence service in the price; the customer pays for the course and our team contacts them.
  const chooseOwnLl = () => {
    if (!LL_SELF_ARRANGE_ENABLED) return;
    setForm({ rtoSelected: [], arrangesOwnLL: true });
  };
  const toggleRto = (code) => {
    const cur = form.rtoSelected || [];
    const next = cur.includes(code) ? cur.filter((c) => c !== code) : [...cur, code];
    setForm({ rtoSelected: next });
  };

  const step2Label = bookingStep2Label(form);
  // "Continue to Review": when the customer can't be scheduled (no instructor / the course doesn't fit), this is where the down payment is offered.
  const goToReview = () => {
    if (activeDpOffer) setDpOffer(activeDpOffer);
    else navigate("/book/review", {
      state: direct && holdLive ? { reviewQuote: readyQuote, holdGroup: softHold.holdGroup } : null,
    });
  };

  const headline = licenceFirst
    ? { title: "Pick your course", subtitle: "We'll sort your licence first, then your lessons." }
    : bookingStep2Headline(form);
  const licenceStatus = qualification?.licences?.["4W"]?.status;
  const heldLicence = wantsClasses ? heldCarLicenceLabel(form) : null;
  const licenceChip =
    licenceStatus === "dl" ? "Has a car driving licence" : licenceStatus === "ll" ? "Has a learner's licence" : licenceStatus === "none" ? "No car licence yet" : null;
  const quoteReady = Boolean(quote) && !quoteLoading && !quoteError;
  const rtoOnlyReady = !wantsClasses && quoteReady && (quote.lines || []).length > 0;

  // UI only: the same condition that disables "Continue to Review", kept in one place so the
  // button and the line of help under it can never disagree. The rules themselves are untouched.
  const reviewBlocked =
    !quoteReady ||
    // RTO + Class: one of the two licence services must be picked (the RTO does not allow classes without an LL)
    (licenceFirst && !rtoChoiceMade) ||
    ownLlCallback ||
    (shortageOnly
      ? !form.courseId || !form.dpOffer
      : direct
      ? !form.courseId || loading || planLoading || candidateLoading || (!isStaleUnpaidBooking(bookingResult) && !shortfallDp && (!planReady || !holdLive))
      : wantsClasses
        ? !form.courseId
        : !rtoOnlyReady);
  const reviewHint = !reviewBlocked
    ? null
    : !quoteReady
      ? "Working out your price. This takes a moment."
      : ownLlCallback
        ? "Confirm the callback above, or choose our licence help, to continue."
      : licenceFirst && !rtoChoiceMade
        ? "Choose your licence help to continue."
      : direct
        ? !form.courseId
          ? "Pick a course to see your lesson times"
          : candidateLoading
            ? "Updating your lesson times…"
            : loading || planLoading
            ? "Finding lesson times that fit you…"
            : !planReady
              ? "Set your start date and when you're free, then tap Show my schedule."
              : "Your hold has ended. Tap Show my schedule to build it again."
        : wantsClasses
          ? "Pick a course to continue."
          : "Choose your licence help to continue.";

  return (
    <div className="lane-shell min-h-[70vh] pb-6">
      <div className="mx-auto w-full max-w-[1200px] px-4 py-8 sm:px-6 sm:py-12">
        <BookingStepper step={2} step2Label={step2Label} />
        
        <header className="mb-6 sm:mb-8">
          <p className="lane-eyebrow">Step 2 of 3</p>
          <h1 className="lane-h1 mt-2">{headline.title}</h1>
          <p className="lane-body mt-2 max-w-2xl">{headline.subtitle}</p>
          {/* Read-only recap of the answers from page 1 (display only). */}
          <div className="mt-4 flex flex-wrap gap-2" data-testid="funnel-chips">
            {displayLocation(form) ? (
              <span className="lane-chip max-w-full">
                <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{displayLocation(form)}</span>
              </span>
            ) : null}
            {licenceChip ? (
              <span className="lane-chip bg-lane-lavender">
                <BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />
                {licenceChip}
              </span>
            ) : null}
          </div>
        </header>

        {heldLicence && (
          <p className="lane-note mb-6" data-testid="licence-validity-reminder">
            <strong>A quick reminder:</strong> Please make sure your {heldLicence} stays valid from your first lesson through your last. If it’s due to expire during the course, please get in touch before booking so we can help.
          </p>
        )}

        {notice ? (
          <p role="alert" className="lane-note-warn mb-6">{notice}</p>
        ) : null}

        {shortageOnly && form.dpOffer ? (
          <p className="lane-note mb-6" data-testid="reserve-banner">
            {shortageDeposit ? `Reserve now with ${formatINR(shortageDeposit)}.` : "Review your reservation deposit before paying."} Fully refundable if we can't assign an instructor.
          </p>
        ) : null}

        <button
          type="button"
          onClick={() => {
            void trackBack("/book");
            navigate("/book");
          }}
          className="-ml-2 mb-3 inline-flex min-h-[44px] items-center gap-1.5 rounded-full px-2 py-1 text-[13px] font-semibold text-lane-grey transition hover:text-lane-ink"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
        </button>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
      <div className="min-w-0 space-y-8">
        {/* Section A: the course (journeys with classes only). */}
        {wantsClasses && (
          <CourseSelector courses={config?.courses || []} courseId={form.courseId} onChange={handleCourse} />
        )}


        {/* Section B: instructor slots (journeys with classes only, once a course is chosen). */}
        {licenceFirst && !shortageOnly ? (
          <div className="lane-card" data-testid="licence-first-card">
            <div className="flex items-start gap-3">
              <span className="lane-roundel lane-roundel-lavender">
                <BadgeCheck className="h-5 w-5" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h2 className="lane-h3">Licence first, lessons next</h2>
                <p className="lane-body mt-2">
                  No need to pick lesson times now. Once your learner's licence is ready, we'll plan your lessons with you.
                </p>
              </div>
            </div>
          </div>
        ) : direct && !form.courseId ? (
          <p className="lane-note" data-testid="choose-course-first">
            Pick a course to see your lesson times
          </p>
        ) : !direct && !licenceFirst ? null : shortageOnly ? (
          form.dpOffer ? null : (
            <p className="lane-note-warn" data-testid="dp-shortage-card">We don't teach at this exact spot yet. Try a nearby place where you can meet your instructor.</p>
          )
        ) : direct ? (
          <>
            <InstructorPreference
              available={femalePreferenceAvailable}
              value={Boolean(form.femalePreference)}
              onChange={(value) => {
                releaseHeld();
                discardUnpaidBooking();
                setForm({ femalePreference: value, startDate: null, preferredSlots: [], planPreview: null, softHold: null });
              }}
            />
            <div className="space-y-6">
              <LearnerOnboardingPreferences
                value={form.learnerPrefs}
                onChange={changePrefs}
                onSubmit={buildSchedule}
                loading={planLoading}
                error={null}
              />
              {planError && (
                <div className="w-full">
                  <BookingErrorNotice error={planError}>
                    {planError.code === "no_availability" || planError.code === "insufficient_slots" ? (
                      <>
                        <button type="button" onClick={() => document.querySelector('[data-testid="learner-prefs"]')?.scrollIntoView({ behavior: "smooth", block: "start" })} data-testid="plan-error-change" className="lane-btn-primary">
                          {planError.code === "no_availability" ? "Change my times" : "Pick another date"}
                        </button>
                        <button type="button" onClick={() => document.querySelector('[data-testid="talk-to-expert"]')?.click()} data-testid="plan-error-expert" className="lane-btn-secondary">
                          Talk to an expert
                        </button>
                      </>
                    ) : null}
                  </BookingErrorNotice>
                </div>
              )}
              {shortfallDp && !dpOffer ? (
                <div className="lane-note-warn w-full" data-testid="shortfall-note">
                  <p className="text-[13px] leading-[1.35]">{shortfallDp.message || "We couldn't fit your lessons into those times."}</p>
                  <button type="button" onClick={() => setDpOffer(shortfallDp)} className="lane-btn-primary lane-btn-lg lane-btn-block mt-3 sm:w-auto" data-testid="shortfall-continue">
                    Continue with down payment
                  </button>
                </div>
              ) : null}

                {planReady && !planLoading ? (
                  <>
                    <p className="lane-note" data-testid="availability-ok">{AVAILABLE_NOTE}</p>
                  </>
                ) : null}
                <CoursePlanList
                  lessons={plan?.lessons}
                  loading={planLoading}
                  error={null}
                  slotDurationMinutes={rules.slotDurationMinutes}
                  editable={Boolean(softHold && holdLive)}
                  editingLesson={editingLesson}
                  candidateSlots={candidates}
                  candidateLoading={candidateLoading}
                  candidateError={candidateError}
                  onChangeLesson={handleChangeLesson}
                  onPickCandidate={handlePickCandidate}
                  onCancelEdit={closeEdit}
                  notice={plan?.notice || null}
                >
                  {planReady && !planLoading ? <div className="mt-3"><PreferredSlotCallback /></div> : null}
                </CoursePlanList>

              </div>
          </>
        ) : null}

        {/* Section C: RTO services (mandatory ones locked on, optional ones tickable). */}
        {quoteError ? (
          <div className="lane-card text-center">
            <BookingErrorNotice error={quoteError} onRetry={retryQuote} />
          </div>
        ) : licenceFirst ? (
          <LicenceServiceSection
            quote={quote}
            loading={quoteLoading}
            selected={form.rtoSelected || []}
            arrangesOwnLL={form.arrangesOwnLL === true}
            onSelect={chooseRto}
            onOwn={chooseOwnLl}
          />
        ) : (
          <RtoServicesSection quote={quote} loading={quoteLoading} selected={form.rtoSelected || []} onToggle={toggleRto} onChoose={chooseRto} service={form.service} singleChoice={licenceFirst || form.service === "RTO_ONLY"} licenceFirst={licenceFirst} />
        )}

        {ownLlCallback ? (
          <SalesCallbackCard
            key="own_ll"
            reason="own_ll"
            answers={{ licence4W: "none", ownLl: true }}
            phone={form.customer?.phone}
          />
        ) : null}

      </div>

      {/* Right rail (sticky on desktop): hold countdown, live summary and the way forward. */}
      <aside className="space-y-4 lg:sticky lg:top-24" aria-label="Your summary">
        {softHold && planReady ? (
          <HoldTimer expiresAt={softHold.expiresAt} onExpired={handleHoldExpired} tentative />
        ) : null}
        {/* Section D: live payment summary. */}
        <PaymentSummary quote={quote} loading={quoteLoading} />
        <div className="flex flex-col items-stretch gap-3">
          <button
            type="button"
            disabled={reviewBlocked}
            style={shortageOnly && !form.dpOffer ? { display: "none" } : undefined}
            onClick={goToReview}
            className="lane-btn-primary lane-btn-lg lane-btn-block"
          >
            {activeDpOffer ? "Reserve my place" : "Review & pay"}
          </button>
          {reviewHint && !(shortageOnly && !form.dpOffer) ? (
            <p className="lane-meta text-center text-[12px]" data-testid="review-hint">{reviewHint}</p>
          ) : null}
        </div>
      </aside>
      </div>
      <DpDialog
        offer={dpOffer}
        licenceFirst={licenceFirst}
        courseId={form.courseId}
        courseName={(config?.courses || []).find((c) => String(c.id) === String(form.courseId))?.name}
        locality={displayLocation(form)}
        hasDl={form.has_a_DL}
        licenceType={qualification?.licences?.["4W"]?.status === "ll" ? "LL" : qualification?.licences?.["4W"]?.status === "dl" ? "DL" : null}
        service={qualification?.service === "CLASSES_ONLY" || qualification?.service === "CLASSES_AND_RTO" ? qualification.service : null}
        licenceServiceCode={licenceFirst ? (form.rtoSelected || []).find((c) => c === BUNDLE_CODE || c === LL_CODE) : null}
        skipPreferences={licenceFirst}
        twoWheelerLicenseState={form.twoWheelerLicenseState}
        onClose={() => setDpOffer(null)}
      />
      <LeadCaptureSheet
        open={holdSheetOpen}
        title="Confirm your details to hold this time"
        intro={`${holdSentence(rules.softHoldMinutes ?? rules.holdMinutes)} while you finish booking. We just need your name and mobile number.`}
        askEmail={false}
        initialValues={form.customer}
        onSubmit={handleHoldLeadSubmit}
        onDismiss={() => setHoldSheetOpen(false)}
      />
      </div>
    </div>
  );
}
