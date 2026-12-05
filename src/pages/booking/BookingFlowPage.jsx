import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useBooking } from "../../context/BookingContext";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { bookingStep2Label } from "../../services/bookingSteps";
import BookingStepper from "../../components/booking/BookingStepper";
import BookingLocationSelector from "../../components/booking/BookingLocationSelector";
import ServiceQualification from "../../components/booking/ServiceQualification";
import { qualificationComplete } from "../../utils/serviceSelection";
import { journeyStep } from "../../utils/licenceJourney";
import { setCallbackTime } from "../../services/bookingApi";
import FunnelEntryGate from "../../components/booking/FunnelEntryGate";
import { getFunnelSessionId, trackFunnelEvent } from "../../utils/funnelTracking";

// ---------------------------------------------------------------------------
// Step 1 follows this exact decision tree — nothing outside it is offered:
//
//   4W Licence?
//   |- Yes -> Select Plan -> (step 2) Add-on -> Slot -> Payment
//   `- No  -> Ask 2W Licence?
//             |- Yes -> Ask K/A Licence?
//             |        |- Yes -> Select Plan -> (step 2) Add-on -> Payment
//             |        `- No  -> Educate (address change + migration) ->
//             |                  Select Plan -> (step 2) Add-on -> Payment
//             `- No  -> Select Plan -> (step 2) Add-on -> Payment
//
// "Select Plan" (the course) always happens here, on step 1. "Select
// Add-on" always happens on step 2 (SchedulePage); "Select Slot" only
// happens there too, and only for 4W-licence holders.
//
// UI-only restyle: markup and classes changed, all state/handlers untouched.
// ---------------------------------------------------------------------------
export default function BookingFlowPage() {
  const { config, loading: configLoading, error: configError, refetch } = useBookingConfig();
  const { form, setForm, setCustomer } = useBooking();
  // Every visitor gives their name and phone as they enter the funnel (no prices are hidden any more).
  const needsEntry = form.entrySession !== getFunnelSessionId();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = location.state?.notice;

  // ---------------------------------------------------------------------------
  // Funnel instrumentation (fire-and-forget; a tracking failure must never
  // break the booking flow).
  //
  // `home_viewed` — the funnel's step-1 surface. The deterministic
  // `client_event_id` collapses a StrictMode double-render / re-mount into a
  // single row on the server.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    void trackFunnelEvent("home_viewed", { page_type: "booking_flow" });
  }, []);

  // `course_list_viewed` — once the plan catalogue is known. The course ids
  // are stored as a comma-separated string (the event log rejects arrays).
  const courseListKey = (config?.courses || []).map((c) => String(c.id)).join(",");
  const courseListTracked = useRef(false);
  useEffect(() => {
    if (courseListTracked.current || !courseListKey) return;
    courseListTracked.current = true;
    const courses = config.courses || [];
    void trackFunnelEvent(
      "course_list_viewed",
      {
        course_count: courses.length,
        course_ids: courseListKey,
        dl_status:
          form.has_a_DL === true
            ? "has_dl"
            : form.has_a_DL === false
              ? "no_dl"
              : "unknown",
      },
      { target: courseListKey },
    );
  }, [courseListKey, config, form.has_a_DL]);

  const handleArea = (patch) => {
    setForm(patch);
  };

  // Location gate: the point is inside the activation zone (an instructor may or may not cover it yet). What happens
  // on page 2 depends on the licence answer: slots when an instructor covers it, the down payment when none does
  // ("Yes, I have one"), the LL/DL pipeline ("No, not yet").
  // Order: sign up -> activation-zone check (outside the zone ends in /book/not-in-area) -> "Do you have a 4W licence?" and
  // what follows it. Everyone is checked against the activation zone, whatever they end up buying.
  const locationOk = form.serviceable === true || form.inActivationZone === true;
  const journey = journeyStep(form);
  // Ready only on a finished path: a Sales-callback ending, or a question still open, is not ready.
  const ready = locationOk && journey.step === "ready" && qualificationComplete(form);

  // The Sales-callback ending: once the request is noted, Continue asks for the preferred time and leads to the thank-you page.
  const onCallback = locationOk && journey.step === "callback";
  const [savingCallback, setSavingCallback] = useState(false);
  const [callbackError, setCallbackError] = useState("");
  const continueFromCallback = async () => {
    if (savingCallback) return;
    if (!form.callbackTime) {
      setForm({ callbackNeedsTime: true });
      document.getElementById("callback-time")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setSavingCallback(true);
    setCallbackError("");
    try {
      await setCallbackTime({ reason: journey.callbackReason, preferredTime: form.callbackTime });
      navigate("/book/callback-thanks", { state: { time: form.callbackTime, phone: form.customer?.phone || "", name: form.customer?.name || "" } });
    } catch (e) {
      setCallbackError(e?.message || "We couldn't save your preferred time. Please try again.");
    } finally {
      setSavingCallback(false);
    }
  };

  const empty =
    !configLoading &&
    !configError &&
    config &&
    Array.isArray(config.areas) &&
    config.areas.length === 0;

  return (
    <div className="lane-shell min-h-[70vh] pb-6">
      <div className="mx-auto w-full max-w-[1120px] px-4 py-8 sm:px-6 sm:py-12">
        <BookingStepper step={1} step2Label={bookingStep2Label(form)} />
        
        <header className="mb-6 sm:mb-8">
          <p className="lane-eyebrow">Book driving lessons</p>
          <h1 className="lane-h1 mt-2">Tell us what you need</h1>
          <p className="lane-body mt-2 max-w-2xl">
            A few quick questions, then we show you only what applies to you.
          </p>
        </header>

        {notice && (
          <div role="status" className="lane-note-warn mb-6">
            {notice}
          </div>
        )}

        {configLoading ? (
          <Loading />
        ) : configError ? (
          <StateCard
            title="We couldn't load booking right now"
            message="Please check your connection and try once more."
            actionLabel="Try again"
            onAction={refetch}
          />
        ) : !config || config.enabled === false ? (
          <StateCard
            title="Online booking opens soon"
            message="Meanwhile, reach out to us and we'll set everything up for you on a call."
          />
        ) : empty ? (
          <StateCard
            title="Bookings open soon"
            message="Check back shortly, or talk to our team to get started today."
          />
        ) : (
          <>
            <div className="space-y-8">
              {/* Order: sign up (name + phone) -> activation-zone check -> licence question. The location check never
                  runs before the details are in, and the licence questions only follow a location that is in the zone. */}
              {!needsEntry && <BookingLocationSelector form={form} onChange={handleArea} hideHeading />}
              {!needsEntry && locationOk && <ServiceQualification form={form} onChange={setForm} />}
            </div>

            <div className="mt-8 flex flex-col items-start gap-3 sm:mt-10">
              <button
                type="button"
                disabled={onCallback ? !form.callbackNoted || savingCallback : !ready}
                onClick={() => (onCallback ? void continueFromCallback() : navigate("/book/schedule"))}
                className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto sm:min-w-[260px]"
              >
                {savingCallback ? "Saving…" : "Continue"}
              </button>
              {callbackError ? <p role="alert" className="lane-note-error" data-testid="callback-save-error">{callbackError}</p> : null}
              {!ready && (!onCallback || !form.callbackNoted) && (
                <p className="lane-meta">
                  {!locationOk
                    ? "Pick your location to continue."
                    : journey.step === "callback"
                      ? "Noting your request…"
                      : "Answer the questions above to continue."}
                </p>
              )}
            </div>
          </>
        )}

        <FunnelEntryGate
          open={needsEntry}
          onCaptured={(customer) => {
            setCustomer(customer);
            setForm({ entrySession: getFunnelSessionId() });
          }}
        />
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="grid place-items-center py-24">
      <div className="animate-pulse text-[15px] text-lane-grey">Getting things ready…</div>
    </div>
  );
}

function StateCard({ title, message, actionLabel, onAction }) {
  return (
    <div className="lane-card p-6 text-center sm:p-8">
      <h2 className="lane-h2">{title}</h2>
      <p className="lane-body mx-auto mt-2 max-w-md">{message}</p>
      {actionLabel && onAction && (
        <button type="button" onClick={onAction} className="lane-btn-primary mt-4">
          {actionLabel}
        </button>
      )}
    </div>
  );
}