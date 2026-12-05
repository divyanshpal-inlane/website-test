import { useState } from "react";
import { CheckCircle2, Loader2, PhoneCall } from "lucide-react";
import { requestSalesCallback, setCallbackTime } from "../../services/bookingApi";
import { CALLBACK_TIMES, callbackTimeLabel } from "../../utils/callbackTimes";
import { trackFunnelEvent } from "../../utils/funnelTracking";

const REASON = "no_preferred_slot";

/**
 * Shown on the schedule page just above the "Slots are available for your preferences" note: for a visitor whose preferred
 * times are not what they get. One tap asks our team to call them (a callback request with the reason "no_preferred_slot",
 * stored like the other callback requests); they may then say when to call. It never blocks or changes the booking:
 * the visitor can still continue with the schedule shown.
 */
export default function PreferredSlotCallback({ phone = "" }) {
  const [state, setState] = useState("idle"); // idle | sending | done | error
  const [error, setError] = useState("");
  const [time, setTime] = useState("");
  const [timeState, setTimeState] = useState("pick"); // pick | saving | saved
  const [timeError, setTimeError] = useState("");

  const ask = async () => {
    setState("sending");
    setError("");
    try {
      await requestSalesCallback({ reason: REASON, answers: {} });
      setState("done");
      void trackFunnelEvent("expert_contact_requested", { cta_location: "no_preferred_slot_callback", page_type: "booking_schedule" }, { target: `${Date.now()}` });
    } catch (e) {
      setError(e?.message || "We couldn't save your request just now. Please try again.");
      setState("error");
    }
  };

  // Choosing a window only selects it; the Submit button saves it.
  const submitTime = async () => {
    if (!time) return;
    setTimeState("saving");
    setTimeError("");
    try {
      await setCallbackTime({ reason: REASON, preferredTime: time });
      setTimeState("saved");
    } catch (e) {
      setTimeError(e?.message || "We couldn't save that time. Please try again.");
      setTimeState("pick");
    }
  };

  if (state === "done") {
    return (
      <div className="rounded-[16px] border-[1.5px] border-lane-ink bg-lane-palelime p-4" data-testid="slot-callback-done" role="status">
        <p className="flex items-start gap-2 text-[14px] font-bold text-lane-ink">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-lane-green" aria-hidden="true" />
          <span>Done! Our team will call you{phone ? ` on ${phone}` : ""} to find a slot that suits you.</span>
        </p>
        {timeState === "saved" ? (
          <p className="mt-3 text-[13px] font-semibold text-lane-ink" data-testid="slot-callback-time-saved">
            Thanks! We'll call you in the {callbackTimeLabel(time)} window.
          </p>
        ) : (
          <>
            <p className="lane-meta mt-2">When should we call? (optional)</p>
            <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label="Preferred time for the call">
              {CALLBACK_TIMES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  role="radio"
                  aria-checked={time === t.key}
                  data-testid={`slot-callback-time-${t.key}`}
                  onClick={() => setTime(t.key)}
                  className={`rounded-full border-[1.5px] border-lane-ink px-3 py-1.5 text-[12px] font-bold text-lane-ink transition ${time === t.key ? "bg-lane-green text-white" : "bg-white hover:bg-lane-lime/30"}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {time ? (
              <button
                type="button"
                onClick={() => void submitTime()}
                disabled={timeState === "saving"}
                data-testid="slot-callback-time-submit"
                className="lane-btn-primary mt-3 w-full sm:w-auto"
              >
                {timeState === "saving" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                Submit
              </button>
            ) : null}
            {timeError ? (
              <p role="alert" className="mt-2 text-[13px] text-red-600" data-testid="slot-callback-time-error">{timeError}</p>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <div data-testid="slot-callback">
      <button
        type="button"
        onClick={() => void ask()}
        disabled={state === "sending"}
        data-testid="slot-callback-button"
        className="lane-btn-secondary lane-btn-block h-auto justify-start gap-3 py-3 text-left"
      >
        {state === "sending" ? <Loader2 className="h-5 w-5 shrink-0 animate-spin" aria-hidden="true" /> : <PhoneCall className="h-5 w-5 shrink-0" aria-hidden="true" />}
        <span className="min-w-0">
          <span className="block text-[14px] font-extrabold leading-[1.3] text-lane-ink">Not getting your preferred slot?</span>
          <span className="block text-[12px] font-normal leading-[1.35] text-lane-grey">Get a callback from us.</span>
        </span>
      </button>
      {state === "error" ? (
        <p role="alert" className="mt-2 text-[13px] text-red-600" data-testid="slot-callback-error">{error}</p>
      ) : null}
    </div>
  );
}
