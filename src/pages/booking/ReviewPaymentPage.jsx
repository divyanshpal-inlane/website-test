import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { useCreateBooking } from "../../hooks/useCreateBooking";
import { useRazorpayCheckout } from "../../hooks/useRazorpayCheckout";
import {
  confirmBooking,
  createRazorpayOrder,
  verifyRazorpayPayment,
  approveBookingPayment,
  sendBookingOnboardingEmail,
  isSlotConflict,
  isHoldExpired,
  isHoldInvalid,
  getSoftHoldStatus,
} from "../../services/bookingApi";
import { getBookingRules } from "../../services/bookingRules";
import { bookingStep2Label } from "../../services/bookingSteps";
import BookingStepper from "../../components/booking/BookingStepper";
import BookingSummary from "../../components/booking/BookingSummary";
import PaymentSummary from "../../components/booking/PaymentSummary";
import { useRtoQuote } from "../../hooks/useRtoQuote";
import { buildQualification, includesClasses, needsLicenceFirst, usesSlots } from "../../utils/serviceSelection";
import { twoWheelerAnswerFor } from "../../utils/licenceJourney";
import { toLearnerPayload } from "../../utils/learnerPreferences";
import CustomerDetails from "../../components/booking/CustomerDetails";
import PaymentSection from "../../components/booking/PaymentSection";
import ScheduleReview from "../../components/booking/ScheduleReview";
import SelectionsSummary from "../../components/booking/SelectionsSummary";
import { trackBack } from "../../utils/journeyEvents";
import { displayLocation } from "../../utils/locationLabel";
import HoldTimer from "../../components/booking/HoldTimer";
import { trackFunnelEvent } from "../../utils/funnelTracking";

const PHONE_RE = /^\d{10}$/;

export default function ReviewPaymentPage() {
  const { config, loading: configLoading } = useBookingConfig();
  const { form, setForm, setCustomer, setBookingResult, bookingResult } = useBooking();
  const { create, creating, resetKey } = useCreateBooking();
  const { openCheckout } = useRazorpayCheckout();
  const navigate = useNavigate();
  const [paying, setPaying] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [payError, setPayError] = useState(null);
  const [formError, setFormError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Service-selection flow: the server's quote (course + RTO lines + total). The server recomputes it again when the
  // booking is created, so this is what the customer sees, never what they are trusted to pay.
  const serviceFlow = Boolean(form.service);
  const wantsClasses = includesClasses(form);
  const qualification = serviceFlow ? buildQualification(form) : null;
  const { quote } = useRtoQuote({ qualification, selected: form.rtoSelected || [], courseId: wantsClasses ? form.courseId || null : null });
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
      sendBack("Please pick your lesson times to hold them.");
      return undefined;
    }
    getSoftHoldStatus()
      .then((res) => {
        if (cancelled) return;
        const live = res?.softHold;
        if (!live || live.holdGroup !== form.softHold.holdGroup) {
          sendBack("Your hold on those lesson times has expired. Please pick your times again.");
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

  if (configLoading) {
    return <div className="grid place-items-center py-32 text-gray-400">Loading…</div>;
  }

  // Only 4W-licence holders went through "Select Slot" on step 2 and hold a
  // schedule to pay for; everyone else is assigned a trainer after payment.
  const direct = usesSlots(form);
  const isDirect = direct;
  const booking = bookingResult?.booking || null;
  const heldSlots = booking?.heldSlots || null;

  // Compute effective installment mode early so it can be used in handlers
  const modes = getBookingRules(config).installmentModes || [];
  const effectiveInstallmentMode = modes.includes(form.installmentMode)
    ? form.installmentMode
    : modes[0] || null;

  const validate = () => {
    if (!form.customer.name || form.customer.name.trim().length < 2) {
      return "Please enter your full name.";
    }
    const phone = (form.customer.phone || "").replace(/\D/g, "");
    if (!PHONE_RE.test(phone)) {
      return "Please enter a valid 10-digit phone number.";
    }
    const email = (form.customer.email || "").trim();
    if (!email) {
      return "Please enter your email address — it is required for your booking.";
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return "Please enter a valid email address.";
    }
    return null;
  };

  const totalAmount = serviceFlow && quote ? quote.summary.total : (config?.courses?.find((c) => c.id === form.courseId)?.price || 0) +
    (config?.addons || [])
      .filter((a) => (form.addonIds || []).includes(a.id))
      .reduce((sum, a) => sum + Number(a.price || 0), 0);

  // Display only: what the confirmation page shows (first class, pickup, what was paid / is due). Nothing here is sent to
  // any server; it travels in the router state of the redirect to /book/success.
  const confirmedSummary = (() => {
    const lessons = [...(heldSlots || [])]
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time).localeCompare(String(b.start_time)))
      .map((l) => ({ lesson: l.lesson, date: l.date, start: l.start_time, end: l.end_time, instructor: l.instructorName || null }));
    const paidToday = effectiveInstallmentMode === "first_half" ? Math.round(totalAmount / 2) : totalAmount;
    return {
      lessons,
      pickup: displayLocation(form) || null,
      paidToday,
      dueLater: Math.max(0, totalAmount - paidToday),
    };
  })();

  const redirectOnConflict = (e) => {
    if (isSlotConflict(e)) {
      resetKey();
      navigate("/book", { replace: true, state: { notice: e.message } });
      return true;
    }
    // A hold that expired or no longer matches: back to the schedule step to pick
    // times again (the lead and details are kept in the form).
    if (isHoldExpired(e) || isHoldInvalid(e)) {
      resetKey();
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
        installmentMode: form.installmentMode,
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
      // The hold became real Schedule rows; it no longer needs a countdown.
      setForm({ softHold: null });
      setNotice("Your lesson times are held while you complete payment.");
    } catch (e) {
      if (redirectOnConflict(e)) return;
      setPayError(e);
    } finally {
      setReserving(false);
    }
  };

  const handlePay = async () => {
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
      if (bookingResult?.status === "paid" && booking) {
        const confirmed = await confirmBooking(booking.bookingId);
        navigate("/book/success", {
          replace: true,
          state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary },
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

      setBookingResult({
        booking,
        customer,
        status: "awaiting_payment",
        at: Date.now(),
      });

      // Payment gateway is deliberately skipped while the booking is in test
      // payment mode: the payment is auto-approved and the booking finalized
      // without any gateway credentials or checkout modal. The live path
      // (Razorpay order -> checkout -> verify) below stays untouched for when
      // live keys are supplied.
      if (getBookingRules(config).paymentMode === "test") {
        const approved = await approveBookingPayment(booking.bookingId);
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
          state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary },
        });
        return;
      }

      // Reuse any existing Razorpay order so retries never create a second
      // charge; if the last modal attempt never paid, the order is still open.
      let order =
        typeof bookingResult?.orderPaymentId === "string"
          ? {
              orderId: bookingResult.orderId,
              paymentId: bookingResult.orderPaymentId,
              keyId: bookingResult.orderKeyId,
              currency: bookingResult.orderCurrency,
            }
          : null;

      if (!order) {
        const created = await createRazorpayOrder({
          learnerId: booking.learnerId,
          courseId: booking.courseId,
          amount: Number(booking.amounts.total),
          email: customer.email || "",
          phone: customer.phone,
          paymentType: "course",
          name: customer.name,
          installmentType: booking.installment.mode === "first_half" ? "first_half" : "full",
          totalAmount: Number(booking.amounts.total),
          installment1Amount: Number(booking.installment.installment1),
          installment2Amount: Number(booking.installment.installment2),
        });
        order = {
          orderId: created.orderId,
          paymentId: created.paymentId,
          keyId: created.keyId,
          currency: created.currency || "INR",
        };
        setBookingResult({
          booking,
          customer,
          status: "order_created",
          orderId: order.orderId,
          orderPaymentId: order.paymentId,
          orderKeyId: order.keyId,
          orderCurrency: order.currency,
          at: Date.now(),
        });
      }

      const payment = await openCheckout({
        key: order.keyId,
        orderId: order.orderId,
        amount: Number(booking.amounts.total),
        currency: order.currency || "INR",
        name: "Lane Driving School",
        description: booking.courseName,
        prefill: { name: customer.name, email: customer.email, phone: customer.phone },
        mode: getBookingRules(config).paymentMode,
      });

      await verifyRazorpayPayment({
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

      navigate("/book/success", {
        replace: true,
        state: { bookingId: booking.bookingId, confirmed: confirmed.success !== false, ...journeyState, summary: confirmedSummary },
      });
    } catch (e) {
      if (redirectOnConflict(e)) return;
      setPayError(e);
    } finally {
      setPaying(false);
    }
  };

  const updateHeldSlots = (updated) => {
    setBookingResult({
      ...bookingResult,
      booking: { ...bookingResult.booking, heldSlots: updated },
    });
  };

  const handleReviewHoldExpired = () => {
    setForm({ softHold: null, planPreview: null });
    navigate("/book/schedule", {
      replace: true,
      state: { notice: "Your hold on those lesson times has expired. Please pick your times again." },
    });
  };

  // UI only: the order summary lives at the top of the payment rail; the hold countdown sits beside the title.
  const summaryNode = serviceFlow ? (
    <PaymentSummary quote={quote} />
  ) : (
    <BookingSummary config={config} form={form} heldSlots={heldSlots} />
  );
  const showHold = isDirect && !booking && Boolean(form.softHold);

  return (
    <div className="lane-shell min-h-[70vh] pb-6">
      <div className="mx-auto w-full max-w-[1200px] px-4 py-8 sm:px-6 sm:py-12">
      <BookingStepper step={3} step2Label={bookingStep2Label(form)} />
      
      <header className="mb-6 sm:mb-8">
        <p className="lane-eyebrow">Review & pay</p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <h1 className="lane-h1">Almost done!</h1>
          {showHold ? <HoldTimer expiresAt={form.softHold.expiresAt} onExpired={handleReviewHoldExpired} /> : null}
        </div>
        <p className="lane-body mt-2 max-w-2xl">
          {isDirect && !booking
            ? "Review your plan, add your details, and hold your lesson times."
            : "Review your schedule, then pay online."}
        </p>
      </header>

      <button
        type="button"
        onClick={() => {
          void trackBack("/book/schedule");
          navigate("/book/schedule");
        }}
        className="mb-5 inline-flex items-center gap-1.5 rounded-full px-1 py-1 text-[13px] font-semibold text-lane-grey transition hover:text-lane-ink"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
      </button>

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
          <p className="lane-h3">{journeyState.ownLL ? "You're bringing your own Learner's Licence" : "Your learner's licence comes first"}</p>
          <p className="lane-body mt-2">
            {journeyState.ownLL
              ? "After you pay, our team will contact you to schedule your classes once your Learner's Licence is ready."
              : "We don't provide classes without a learner's or driving licence. After you pay, our licence team will first get your learner's licence made, and then schedule your classes with you."}
          </p>
        </div>
      )}

      {!isDirect ? (
        <PaymentSection
          leading={
            <CustomerDetails
              areaName={form.areaName}
              customer={form.customer}
              onChange={setCustomer}
              locationName={displayLocation(form)}
            />
          }
          summary={summaryNode}
          totalAmount={totalAmount}
          installmentMode={effectiveInstallmentMode}
          modes={modes}
          onInstallmentChange={(installmentMode) => {
            setBookingResult(null);
            setPayError(null);
            setForm({ installmentMode });
          }}
          onPay={handlePay}
          paying={paying || creating}
          error={payError || (formError ? { message: formError } : null)}
        />
      ) : booking ? (
        <PaymentSection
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
          installmentMode={effectiveInstallmentMode}
          modes={modes}
          onInstallmentChange={(installmentMode) => {
            setBookingResult(null);
            setPayError(null);
            setForm({ installmentMode });
          }}
          onPay={handlePay}
          paying={paying || creating}
          error={payError || (formError ? { message: formError } : null)}
        />
      ) : (
        <PaymentSection
          leading={
            <CustomerDetails
              areaName={form.areaName}
              customer={form.customer}
              onChange={setCustomer}
              locationName={displayLocation(form)}
            />
          }
          summary={summaryNode}
          totalAmount={totalAmount}
          installmentMode={form.installmentMode}
          modes={modes}
          onInstallmentChange={(installmentMode) => {
            setBookingResult(null);
            setPayError(null);
            setForm({ installmentMode });
          }}
          onPay={handleReserve}
          payLabel="Review & hold my lessons"
          paying={reserving || creating}
          error={payError || (formError ? { message: formError } : null)}
        />
      )}
      </div>
    </div>
  );
}