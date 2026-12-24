import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { useCreateBooking } from "../../hooks/useCreateBooking";
import { useRazorpayCheckout } from "../../hooks/useRazorpayCheckout";
import {
  confirmBooking,
  createRazorpayOrder,
  checkFunnelPurchase,
  verifyRazorpayPayment,
  approveBookingPayment,
  sendBookingOnboardingEmail,
  isSlotConflict,
  isHoldExpired,
  isHoldInvalid,
  getSoftHoldStatus,
  extendBookingHold,
  getBookingHoldStatus,
  changeHeldBookingPaymentPlan,
} from "../../services/bookingApi";
import { getBookingRules } from "../../services/bookingRules";
import { isFullPaymentOnlyCourse } from "../../utils/fullPaymentOnly";
import { bookingStep2Label } from "../../services/bookingSteps";
import BookingStepper from "../../components/booking/BookingStepper";
import BookingSummary from "../../components/booking/BookingSummary";
import PaymentSummary from "../../components/booking/PaymentSummary";
import { useRtoQuote } from "../../hooks/useRtoQuote";
import { buildQualification, includesClasses, needsLicenceFirst, usesSlots } from "../../utils/serviceSelection";
import { heldCarLicenceLabel, noLicenceReady, twoWheelerAnswerFor } from "../../utils/licenceJourney";
import { toLearnerPayload } from "../../utils/learnerPreferences";
import CustomerDetails from "../../components/booking/CustomerDetails";
import PaymentSection from "../../components/booking/PaymentSection";
import ScheduleReview from "../../components/booking/ScheduleReview";
import SelectionsSummary from "../../components/booking/SelectionsSummary";
import { trackBack } from "../../utils/journeyEvents";
import { displayLocation } from "../../utils/locationLabel";
import HoldTimer from "../../components/booking/HoldTimer";
import { getFunnelSessionId, trackFunnelEvent } from "../../utils/funnelTracking";
import { bookingPaymentAmounts, bookingPriceQuote, paymentAmounts, paymentAmountsChanged, toPaise, validateBookingPaymentPlan } from "../../utils/reviewPricing";

const PHONE_RE = /^\d{10}$/;

export default function ReviewPaymentPage() {
  const { config, loading: configLoading } = useBookingConfig();
  const { form, setForm, setCustomer, setBookingResult, bookingResult } = useBooking();
  const { create, creating, resetKey } = useCreateBooking();
  const { openCheckout } = useRazorpayCheckout();
  const navigate = useNavigate();
  const { state: reviewEntry } = useLocation();
  const [paying, setPaying] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [savingPaymentPlan, setSavingPaymentPlan] = useState(false);
  const [payError, setPayError] = useState(null);
  const [formError, setFormError] = useState(null);
  const [notice, setNotice] = useState(null);
  // When the lesson times of the created booking stop being held (the server's word; moved forward while the customer pays).
  const [bookingHoldEnd, setBookingHoldEnd] = useState(null);
  // True while a booking is being made or paid: nothing may throw the customer out of the page then.
  const busyRef = useRef(false);
  busyRef.current = paying || reserving || creating || savingPaymentPlan;
  const holdBookingId = bookingResult?.booking?.bookingId || null;
  const holdPending = Boolean(holdBookingId) && ["awaiting_payment", "order_created"].includes(bookingResult?.status);
  const savedPaymentAmounts = bookingPaymentAmounts(bookingResult?.booking);
  const canRequestPaymentPlan = holdPending && (usesSlots(form) || bookingResult?.booking?.heldSlots?.length > 0);
  const recoverPaymentPlan = canRequestPaymentPlan && !savedPaymentAmounts;

  // Service-selection flow: the server's quote (course + RTO lines + total). The server recomputes it again when the
  // booking is created, so this is what the customer sees, never what they are trusted to pay.
  const serviceFlow = Boolean(form.service);
  const wantsClasses = includesClasses(form);
  const heldLicence = wantsClasses ? heldCarLicenceLabel(form) : null;
  const qualification = serviceFlow ? buildQualification(form) : null;
  const { quote, loading: quoteLoading, error: quoteError, retry: retryQuote } = useRtoQuote({
    qualification,
    selected: form.rtoSelected || [],
    courseId: wantsClasses ? form.courseId || null : null,
    initialQuote: form.softHold?.holdGroup && form.softHold.holdGroup === reviewEntry?.holdGroup
      ? reviewEntry.reviewQuote : null,
  });
  // What the success page needs to say (the form is reset when it opens).
  const journeyState = { rtoOnly: form.service === "RTO_ONLY", licenceFirst: needsLicenceFirst(form), ownLL: qualification?.ownLicence === true };
  const serviceFields = () => ({
    // "Do you have a 2W LL/DL?" (and "same state?"): a 2W fact kept apart from the 4W fields.
    ...(twoWheelerAnswerFor(form) ? { twoWheelerAnswer: twoWheelerAnswerFor(form) } : {}),
    ...(serviceFlow ? { qualification, rtoSelected: form.rtoSelected || [], scheduleNow: usesSlots(form) } : {}),
    // The preferences the held plan was built from are kept on the booking and pre-fill the learner app.
    ...(usesSlots(form) && form.learnerPrefs ? { learnerPrefs: toLearnerPayload(form.learnerPrefs) } : {}),
  });

  // ---------------------------------------------------------------------------
  // Funnel instrumentation (fire-and-forget).
  //
  // `plan_page_viewed` — the customer reached the review / plan page. It fires
  // once per visit (the deterministic `client_event_id` collapses a StrictMode
  // double-render, a re-mount and a retry into a single row on the server).
  // ---------------------------------------------------------------------------
  const planPageTracked = useRef(false);
  useEffect(() => {
    // Wait for the catalogue: the course's lesson count is needed for the event,
    // and the event fires once per visit.
    if (planPageTracked.current || !form.courseId || !config) return;
    planPageTracked.current = true;
    const course =
      form.course ||
      (config?.courses || []).find((c) => c.id === form.courseId) ||
      null;
    void trackFunnelEvent(
      "plan_page_viewed",
      {
        course_id: form.courseId ? String(form.courseId) : null,
        course_code: course?.code == null ? null : String(course.code),
        total_lessons:
          Number(course?.totalLessons ?? course?.total_lessons ?? 0) || 0,
        plan_mode: usesSlots(form) ? "direct" : "assign_later",
      },
      { target: String(form.courseId ?? "") },
    );
  }, [form.courseId, form.course, form.has_a_DL, config]);

  // Phase 3: a 4W learner's plan must be held before it can be paid for. After a
  // reload, confirm with the server that the hold is still live.
  useEffect(() => {
    const isDirectPlan = usesSlots(form);
    if (!isDirectPlan || bookingResult?.booking || !form.courseId) return undefined;
    let cancelled = false;
    const sendBack = (message) => {
      setForm({ softHold: null, planPreview: null });
      navigate("/book/schedule", { replace: true, state: { notice: message } });
    };
    if (!form.softHold) {
      sendBack("Pick your lesson times to hold them.");
      return undefined;
    }
    getSoftHoldStatus()
      .then((res) => {
        if (cancelled) return;
        const live = res?.softHold;
        if (!live || live.holdGroup !== form.softHold.holdGroup) {
          sendBack("Your hold on those lessons has ended. Please pick your times again.");
        } else if (live.expiresAt !== form.softHold.expiresAt) {
          setForm({ softHold: { ...form.softHold, expiresAt: live.expiresAt } });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Once per mount; the hold is re-checked whenever this page is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The lesson times of a created booking are held for a limited time. Opening the page again (or a reload) asks the server whether
  // the hold is still alive: if it ended, the customer is told and asked to pick again, BEFORE they can pay.
  useEffect(() => {
    if (!holdPending) return undefined;
    let cancelled = false;
    getBookingHoldStatus(holdBookingId, { includePaymentPlan: recoverPaymentPlan })
      .then((res) => {
        if (cancelled) return;
        if (res?.held && res.expiresAt) setBookingHoldEnd(res.expiresAt);
        if (!recoverPaymentPlan || !res?.paymentPlan) return;
        setBookingResult((current) => {
          if (current?.booking?.bookingId !== holdBookingId || bookingPaymentAmounts(current.booking)) return current;
          const plan = validateBookingPaymentPlan(current.booking, res.paymentPlan);
          return plan ? { ...current, booking: { ...current.booking, installment: plan.installment } } : current;
        });
      })
      .catch((e) => {
        if (!cancelled && isHoldExpired(e)) {
          setBookingResult(null);
          setForm({ softHold: null, planPreview: null });
          navigate("/book/schedule", { replace: true, state: { notice: e.message } });
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holdBookingId, holdPending, recoverPaymentPlan]);

  // While the customer is paying (the payment window is open), keep their times: the server moves the hold forward every minute.
  // If the hold cannot be extended any more the payment is not interrupted: a payment that still goes through is kept safe
  // server-side (the customer is contacted to schedule).
  useEffect(() => {
    if (!paying || !holdBookingId) return undefined;
    const beat = () =>
      extendBookingHold(holdBookingId)
        .then((res) => res?.expiresAt && setBookingHoldEnd(res.expiresAt))
        .catch(() => {});
    const id = setInterval(beat, 60_000);
    return () => clearInterval(id);
  }, [paying, holdBookingId]);

  if (configLoading) {
    return <div className="grid place-items-center py-32 text-gray-400">Loading…</div>;
  }

  // Only 4W-licence holders went through "Select Slot" on step 2 and hold a
  // schedule to pay for; everyone else is assigned a trainer after payment.
  const direct = usesSlots(form);
  const isDirect = direct;
  const booking = bookingResult?.booking || null;
  const heldSlots = booking?.heldSlots || null;
  // A failed switch or another tab creating an order can report a temporary lock.
  // Never make that response a permanent browser lock: each new switch is checked on the server.
  const installmentLocked = Boolean(booking) && !canRequestPaymentPlan;

  // Compute effective installment mode early so it can be used in handlers
  const selectedCourse = form.course || (config?.courses || []).find((c) => c.id === form.courseId) || null;
  // the Demo Lesson (and an RTO-only order) is always paid in full: no "pay half now"
  const fullPaymentOnly = journeyState.rtoOnly || isFullPaymentOnlyCourse(selectedCourse?.name);
  const modes = fullPaymentOnly ? ["full"] : getBookingRules(config).installmentModes || [];
  const effectiveInstallmentMode = booking?.installment?.mode || (modes.includes(form.installmentMode)
    ? form.installmentMode
    : modes[0] || null);

  const validate = () => {
    if (!form.customer.name || form.customer.name.trim().length < 2) {
      return "Please enter your name";
    }
    const phone = (form.customer.phone || "").replace(/\D/g, "");
    if (!PHONE_RE.test(phone)) {
      return "Enter a valid 10-digit mobile number";
    }
    const email = (form.customer.email || "").trim();
    if (!email) {
      return "Please enter your email. We send your booking confirmation there.";
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return "Please enter a valid email address";
    }
    if (!(form.customer.address || "").trim()) {
      return "Please enter your pickup address";
    }
    return null;
  };

  const savePaymentPlanLocally = ({ installment, locked }) => {
    setBookingResult((current) => current?.booking?.bookingId === booking.bookingId ? {
      ...current,
      booking: { ...current.booking, installment },
      // The server replaced the unpaid order: the next payment creates a fresh one for the new amount.
      ...(locked ? {} : { status: "awaiting_payment", orderId: undefined, orderPaymentId: undefined }),
    } : current);
    setForm({ installmentMode: installment.mode });
  };

  const handleInstallmentChange = async (installmentMode) => {
    if (installmentLocked || busyRef.current || !modes.includes(installmentMode) ||
      (installmentMode === effectiveInstallmentMode && (!booking || savedPaymentAmounts))) return false;
    setPayError(null);
    if (!booking) {
      setForm({ installmentMode });
      return true;
    }

    setNotice(null);
    setSavingPaymentPlan(true);
    try {
      const response = await changeHeldBookingPaymentPlan(booking.bookingId, installmentMode);
      const plan = validateBookingPaymentPlan(booking, response, installmentMode);
      if (!plan) {
        setPayError({ message: "We couldn't confirm the new payment option. No payment was taken. Please try again." });
        return false;
      }
      savePaymentPlanLocally(plan);
      if (plan.locked) {
        setNotice("We couldn't switch payment options yet. You can retry the saved option, or wait a moment and try switching again.");
        return false;
      }
      return true;
    } catch (e) {
      if (!redirectOnConflict(e)) setPayError(e);
      return false;
    } finally {
      setSavingPaymentPlan(false);
    }
  };

  const needsFreshHold = () => {
    if (!direct || booking || form.softHold?.holdGroup) return false;
    resetKey();
    setForm({ softHold: null, planPreview: null, selectedSlots: [] });
    navigate("/book/schedule", {
      replace: true,
      state: { notice: "Please choose your lesson times again before continuing. Your previous lesson plan no longer has an active hold." },
    });
    return true;
  };

  const quotedTotal = serviceFlow ? quote?.summary?.total : Number(config?.courses?.find((c) => c.id === form.courseId)?.price || 0) +
    (config?.addons || [])
      .filter((a) => (form.addonIds || []).includes(a.id))
      .reduce((sum, a) => sum + Number(a.price || 0), 0);
  const reviewAmounts = booking ? savedPaymentAmounts : paymentAmounts(quotedTotal, effectiveInstallmentMode);
  const totalAmount = reviewAmounts?.total ?? null;
  const priceReady = Boolean(reviewAmounts) && (Boolean(booking) || !serviceFlow || (!quoteLoading && !quoteError && Boolean(quote)));
  const priceError = booking && !reviewAmounts
    ? { message: "We couldn't load your saved booking price. Please reload before paying." }
    : !booking && serviceFlow ? quoteError : null;

  // Display only: what the confirmation page shows (first class, pickup, what was paid / is due). Nothing here is sent to
  // any server; it travels in the router state of the redirect to /book/success.
  const confirmedSummary = (paidBooking) => {
    const paidAmounts = bookingPaymentAmounts(paidBooking);
    const lessons = [...(paidBooking?.heldSlots || [])]
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time).localeCompare(String(b.start_time)))
      .map((l) => ({ lesson: l.lesson, date: l.date, start: l.start_time, end: l.end_time, instructor: l.instructorName || null }));
    return {
      lessons,
      pickup: displayLocation(form) || null,
      paidToday: paidAmounts?.payNow,
      dueLater: paidAmounts?.dueLater,
    };
  };

  const redirectOnConflict = (e) => {
    if (e?.code === "phone_otp_required" || e?.code === "contact_otp_required") {
      setForm({ contactVerifiedSession: null });
      navigate("/book", { replace: true, state: { notice: e.message } });
      return true;
    }
    if (isSlotConflict(e)) {
      resetKey();
      navigate("/book", { replace: true, state: { notice: e.message } });
      return true;
    }
    // A hold that expired or no longer matches: back to the schedule step to pick
    // times again (the lead and details are kept in the form).
    if (isHoldExpired(e) || isHoldInvalid(e)) {
      resetKey();
      setBookingResult(null);
      setForm({ softHold: null, planPreview: null });
      navigate("/book/schedule", { replace: true, state: { notice: e.message } });
      return true;
    }
    return false;
  };

  const buildCustomer = () => ({
    name: form.customer.name.trim(),
    email: form.customer.email.trim(),
    phone: form.customer.phone.replace(/\D/g, ""),
    city: form.customer.city?.trim() || null,
    address: form.customer.address?.trim() || null,
    lat: form.latitude,
    lng: form.longitude,
  });

  // Stage A: hold the entire course schedule (licensed learners). Creates the
  // booking + reserves all lessons for the hidden same-instructor plan.
  const handleReserve = async () => {
    if (!priceReady || reserving || creating) return;
    if (needsFreshHold()) return;
    setPayError(null);
    setFormError(null);
    setNotice(null);

    const invalid = validate();
    if (invalid) {
      setFormError(invalid);
      return;
    }

    setReserving(true);
    try {
      const created = await create({
        areaId: form.areaId,
        courseId: wantsClasses || !serviceFlow ? form.courseId : undefined,
        caseType: form.caseType,
        ...serviceFields(),
        customer: buildCustomer(),
        has_a_DL: form.has_a_DL,
        twoWheelerLicenseState: form.twoWheelerLicenseState,
        kaLicence: form.kaLicence,
        femaleInstructorPreference: form.femalePreference,
        addonIds: form.addonIds,
        installmentMode: effectiveInstallmentMode,
        latitude: form.latitude,
        longitude: form.longitude,
        locationName: displayLocation(form) || undefined,
        softHoldGroup: direct ? form.softHold?.holdGroup ?? null : null,
        firstSlot: undefined,
        slots:
          form.planPreview?.ok === true && Array.isArray(form.planPreview.lessons)
            ? form.planPreview.lessons.map((l) => ({
                date: l.date,
                start_time: l.start_time,
                end_time: l.end_time,
              }))
            : undefined,
      });
      setBookingResult({ booking: created, customer: buildCustomer(), status: "awaiting_payment", at: Date.now() });
      // The hold became real Schedule rows held for a limited time: show the countdown of THAT hold from now on.
      setBookingHoldEnd(new Date(Date.now() + (getBookingRules(config).holdMinutes || 15) * 60_000).toISOString());
      setForm({ softHold: null });
      setNotice(paymentAmountsChanged(reviewAmounts, bookingPaymentAmounts(created))
        ? "Your lesson times are held. The price or payment plan has changed; please review the updated amounts before paying."
        : "Your lesson times are held while you complete payment.");
    } catch (e) {
      if (redirectOnConflict(e)) return;
      setPayError(e);
    } finally {
      setReserving(false);
    }
  };

  const handlePay = async () => {
    if (!priceReady || busyRef.current) return;
    if (needsFreshHold()) return;
    setPayError(null);
    setFormError(null);
    setNotice(null);

    const invalid = validate();
    if (invalid) {
      setFormError(invalid);
      return;
    }

    setPaying(true);
    try {
      // Already paid but confirmation crashed mid-way (e.g. network) —
      // re-run confirmation only; never creates a second order.
      if (bookingResult?.status === "paid" && bookingResult?.booking) {
        const confirmed = await confirmBooking(bookingResult.booking.bookingId);
        try {
          await sendBookingOnboardingEmail({ bookingId: bookingResult.booking.bookingId });
        } catch (emailError) {
          console.error("Onboarding email failed:", emailError);
        }
        navigate("/book/success", {
          replace: true,
          state: { bookingId: bookingResult.booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary(bookingResult.booking) },
        });
        return;
      }

      let customer = bookingResult?.customer;
      let booking = bookingResult?.booking;

      if (!booking) {
        customer = buildCustomer();
        booking = await create({
          areaId: form.areaId,
          courseId: wantsClasses || !serviceFlow ? form.courseId : undefined,
          caseType: form.caseType,
          ...serviceFields(),
          customer,
          has_a_DL: form.has_a_DL,
          twoWheelerLicenseState: form.twoWheelerLicenseState,
          kaLicence: form.kaLicence,
          femaleInstructorPreference: form.femalePreference,
          addonIds: form.addonIds,
          installmentMode: effectiveInstallmentMode,
          latitude: form.latitude,
          longitude: form.longitude,
          locationName: displayLocation(form) || undefined,
          softHoldGroup: direct ? form.softHold?.holdGroup ?? null : null,
          firstSlot: undefined,
          slots:
            form.planPreview?.ok === true && Array.isArray(form.planPreview.lessons)
              ? form.planPreview.lessons.map((l) => ({
                  date: l.date,
                  start_time: l.start_time,
                  end_time: l.end_time,
                }))
              : undefined,
        });
      }

      if (!bookingResult?.booking) {
        setBookingResult({ booking, customer, status: "awaiting_payment", at: Date.now() });
      }

      // A new booking or idempotent replay can differ from the quote the
      // learner accepted. Render its saved amounts and require a fresh click.
      const savedAmounts = bookingPaymentAmounts(booking);
      if (!savedAmounts) throw new Error("We couldn't load your saved booking price. Please reload before paying.");
      if (paymentAmountsChanged(reviewAmounts, savedAmounts)) {
        setNotice("The price or payment plan has changed. Please review the updated amounts, then select Pay securely to continue.");
        return;
      }

      // Starting to pay: a customer who is in time keeps their lesson times for as long as they are paying; one who is too late is
      // stopped HERE (hold_expired, handled below), before any payment can be taken.
      const held = await extendBookingHold(booking.bookingId);
      if (held?.expiresAt) setBookingHoldEnd(held.expiresAt);

      // Payment gateway is deliberately skipped while the booking is in test
      // payment mode: the payment is auto-approved and the booking finalized
      // without any gateway credentials or checkout modal. The live path
      // (Razorpay order -> checkout -> verify) below stays untouched for when
      // live keys are supplied.
      const { paymentMode, paymentModuleEnabled } = getBookingRules(config);
      if (paymentModuleEnabled === undefined) {
        throw new Error("Payment configuration isn't available. Please refresh and try again.");
      }
      if (!paymentModuleEnabled) {
        const approved = await approveBookingPayment(booking.bookingId, booking.installment.mode);
        setBookingResult({
          booking,
          customer,
          status: "paid",
          orderId: approved?.paymentId,
          at: Date.now(),
        });
        const confirmed = await confirmBooking(booking.bookingId);
        try {
          await sendBookingOnboardingEmail({ bookingId: booking.bookingId });
        } catch (emailError) {
          console.error("Onboarding email failed:", emailError);
        }
        navigate("/book/success", {
          replace: true,
          state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary(booking) },
        });
        return;
      }

      // The server owns order reuse and recovers a captured payment if the browser callback was lost.
      const order = await createRazorpayOrder({
        bookingId: booking.bookingId,
        learnerId: booking.learnerId,
        installmentMode: booking.installment.mode,
      });
      if (order.alreadyCompleted) {
        setBookingResult({ booking, customer, status: "paid", at: Date.now() });
        const confirmed = await confirmBooking(booking.bookingId);
        try {
          await sendBookingOnboardingEmail({ bookingId: booking.bookingId });
        } catch (emailError) {
          console.error("Onboarding email failed:", emailError);
        }
        navigate("/book/success", {
          replace: true,
          state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary(booking) },
        });
        return;
      }
      setBookingResult({ booking, customer, status: "order_created", orderId: order.orderId, orderPaymentId: order.paymentId, at: Date.now() });

      if (Number(order.amount) !== toPaise(savedAmounts.payNow) || (order.currency && order.currency !== "INR")) {
        throw new Error("The checkout amount doesn't match your booking. Please reload before paying.");
      }

      // Advisory only: the order step already refuses a callback-locked customer. After Razorpay is closed or the app is switched,
      // this tab can lose its funnel session; that must not stop a customer who already has a saved booking from paying again.
      await checkFunnelPurchase().catch((e) => { if (e?.code !== "lead_required") throw e; });
      const payment = await openCheckout({
        key: order.keyId,
        orderId: order.orderId,
        amount: Number(order.amount) / 100,
        currency: order.currency || "INR",
        name: "Lane Driving School",
        description: booking.courseName,
        prefill: { name: customer.name, email: customer.email, phone: customer.phone },
        mode: paymentMode,
      });

      await verifyRazorpayPayment({
        bookingId: booking.bookingId,
        razorpay_order_id: payment.razorpay_order_id,
        razorpay_payment_id: payment.razorpay_payment_id,
        razorpay_signature: payment.razorpay_signature,
        paymentId: order.paymentId,
      });

      setBookingResult({
        booking,
        customer,
        status: "paid",
        orderId: order.orderId,
        orderPaymentId: order.paymentId,
        orderKeyId: order.keyId,
        orderCurrency: order.currency,
        at: Date.now(),
      });

      const confirmed = await confirmBooking(booking.bookingId);
      try {
        await sendBookingOnboardingEmail({ bookingId: booking.bookingId });
      } catch (emailError) {
        console.error("Onboarding email failed:", emailError);
      }

      navigate("/book/success", {
        replace: true,
        state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary(booking) },
      });
    } catch (e) {
      if (redirectOnConflict(e)) return;
      const plan = booking && e?.code === "payment_plan_changed" && validateBookingPaymentPlan(booking, e.details);
      if (plan) {
        savePaymentPlanLocally(plan);
        setNotice(e.message);
        return;
      }
      if (e?.code === "payment_cancelled") {
        setPayError({
          code: "payment_cancelled",
          action: canRequestPaymentPlan && modes.length > 1
            ? "Your booking and held times are unchanged. Retry this payment or choose a different payment option."
            : "Retry with the saved payment option when you're ready.",
        });
      } else {
        setPayError(e);
      }
    } finally {
      setPaying(false);
    }
  };

  const updateHeldSlots = (updated) => {
    setBookingResult((current) => booking && current?.booking?.bookingId === booking.bookingId ? {
      ...current,
      booking: { ...current.booking, heldSlots: updated },
    } : current);
  };

  const handleReviewHoldExpired = () => {
    // The countdown must never throw out a customer whose booking is being made or paid right now (that booking has taken over
    // the hold; if it failed because the hold really ended, the server's answer sends them back).
    if (busyRef.current) return;
    setForm({ softHold: null, planPreview: null });
    navigate("/book/schedule", {
      replace: true,
      state: { notice: "Your hold on those lessons has ended. Please pick your times again." },
    });
  };

  // UI only: the order summary lives at the top of the payment rail; the hold countdown sits beside the title.
  const summaryNode = booking || serviceFlow ? (
    <PaymentSummary quote={booking ? bookingPriceQuote(booking) : quote} loading={!booking && quoteLoading} />
  ) : (
    <BookingSummary config={config} form={form} heldSlots={heldSlots} />
  );
  const showHold = isDirect && !booking && Boolean(form.softHold);
  // After the booking is made its lesson times are held for a limited time too (extended while paying).
  const showBookingHold = holdPending && Boolean(bookingHoldEnd) && !paying;
  const handleBookingHoldExpired = () => {
    if (busyRef.current) return;
    setBookingResult(null);
    resetKey();
    setForm({ softHold: null, planPreview: null });
    navigate("/book/schedule", {
      replace: true,
      state: { notice: "Your hold on those lessons has ended. No payment was taken. Please pick your times again." },
    });
  };

  if (getBookingRules(config).contactOtpEnabled && !booking && form.contactVerifiedSession !== getFunnelSessionId()) {
    return <Navigate to="/book" replace />;
  }
  if (form.licences?.["4W"]?.status === "none" && !bookingResult?.booking && (!journeyState.licenceFirst || !noLicenceReady(form))) {
    return <Navigate to="/book" replace />;
  }
  if (journeyState.licenceFirst && !bookingResult?.booking && form.serviceable !== true) {
    return <Navigate to="/book/schedule" replace />;
  }

  return (
    <div className="lane-shell min-h-[70vh] pb-6">
      <div className="mx-auto w-full max-w-[1200px] px-4 py-8 sm:px-6 sm:py-12">
      <BookingStepper step={3} step2Label={bookingStep2Label(form)} />
      
      <header className="mb-6 sm:mb-8">
        <p className="lane-eyebrow">Step 3 of 3</p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <h1 className="lane-h1">Almost in the driver's seat</h1>
          {showHold ? <HoldTimer expiresAt={form.softHold.expiresAt} onExpired={handleReviewHoldExpired} tentative /> : null}
          {showBookingHold ? <HoldTimer key={bookingHoldEnd} expiresAt={bookingHoldEnd} onExpired={handleBookingHoldExpired} /> : null}
        </div>
        <p className="lane-body mt-2 max-w-2xl">
          {needsLicenceFirst(form)
            ? "Check your plan, add your details and pay. We'll start on your licence right away."
            : isDirect && !booking
              ? "Check your details and hold your lesson times first. You'll pay in the next step."
              : "Check your plan, add your details and pay to lock your lessons."}
        </p>
      </header>

      <button
        type="button"
        disabled={busyRef.current}
        onClick={() => {
          void trackBack("/book/schedule");
          navigate("/book/schedule");
        }}
        className="mb-5 inline-flex items-center gap-1.5 rounded-full px-1 py-1 text-[13px] font-semibold text-lane-grey transition hover:text-lane-ink"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
      </button>

      {!booking && quoteError && (
        <button type="button" onClick={retryQuote} className="lane-btn-secondary mb-5">
          Retry loading price
        </button>
      )}

      {bookingResult?.booking?.replay === true && (
        <p className="lane-note-warn mb-5">
          We found your earlier booking and kept it as-is — you can continue paying for it.
        </p>
      )}

      {notice && (
        <p className="lane-note mb-5">{notice}</p>
      )}

      <SelectionsSummary form={form} rtoNames={(quote?.lines || []).filter((l) => !l.includedIn && Number(l.price) > 0).map((l) => l.name).filter(Boolean)} />

      {needsLicenceFirst(form) && (
        <div className="lane-card mb-5" data-testid="review-licence-first">
          <p className="lane-h3">{journeyState.ownLL ? "You're getting your own learner's licence" : "Licence first, lessons next"}</p>
          <p className="lane-body mt-2">
            {journeyState.ownLL
              ? "Once it's ready, share it in the Lane app or on WhatsApp and we'll plan your lessons."
              : "After you pay, we apply for your learner's licence. Once it's ready, we plan your lessons with you."}
          </p>
        </div>
      )}

      {!isDirect ? (
        <PaymentSection
          heldLicence={heldLicence}
          leading={
            <CustomerDetails
              customer={form.customer}
              onChange={setCustomer}
              locationName={displayLocation(form)}
            />
          }
          summary={summaryNode}
          totalAmount={totalAmount}
          amounts={reviewAmounts}
          disabled={!priceReady}
          installmentMode={effectiveInstallmentMode}
          modes={[...new Set([...modes, effectiveInstallmentMode])].filter(Boolean)}
          installmentLocked={installmentLocked}
          savingPaymentPlan={savingPaymentPlan}
          onInstallmentChange={handleInstallmentChange}
          onPay={handlePay}
          paying={paying || creating}
          error={payError || priceError || (formError ? { message: formError } : null)}
        />
      ) : booking ? (
        <PaymentSection
          heldLicence={heldLicence}
          leading={
            <ScheduleReview
              bookingId={booking.bookingId}
              heldSlots={heldSlots}
              holdMinutes={getBookingRules(config).holdMinutes}
              onChanged={updateHeldSlots}
              onHoldExpired={(message) => {
                resetKey();
                setForm({ startDate: null, preferredSlots: [], planPreview: null });
                navigate("/book", { replace: true, state: { notice: message } });
              }}
            />
          }
          summary={summaryNode}
          totalAmount={totalAmount}
          amounts={reviewAmounts}
          disabled={!priceReady}
          installmentMode={effectiveInstallmentMode}
          modes={[...new Set([...modes, effectiveInstallmentMode])].filter(Boolean)}
          installmentLocked={installmentLocked}
          savingPaymentPlan={savingPaymentPlan}
          onInstallmentChange={handleInstallmentChange}
          onPay={handlePay}
          paying={paying || creating}
          error={payError || priceError || (formError ? { message: formError } : null)}
        />
      ) : (
        <PaymentSection
          heldLicence={heldLicence}
          leading={
            <CustomerDetails
              customer={form.customer}
              onChange={setCustomer}
              locationName={displayLocation(form)}
            />
          }
          summary={summaryNode}
          totalAmount={totalAmount}
          amounts={reviewAmounts}
          disabled={!priceReady}
          installmentMode={effectiveInstallmentMode}
          modes={[...new Set([...modes, effectiveInstallmentMode])].filter(Boolean)}
          installmentLocked={installmentLocked}
          onInstallmentChange={handleInstallmentChange}
          onPay={handleReserve}
          payLabel="Hold my lessons"
          paying={reserving || creating}
          error={payError || priceError || (formError ? { message: formError } : null)}
        />
      )}
      </div>
    </div>
  );
}
