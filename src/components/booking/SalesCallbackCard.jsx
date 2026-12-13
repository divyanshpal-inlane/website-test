import { useEffect, useRef, useState } from "react";
import { Clock, Loader2, PhoneCall, RotateCcw } from "lucide-react";
import { requestSalesCallback } from "../../services/bookingApi";
import { useBooking } from "../../context/BookingContext";
import { CALLBACK_TIMES, callbackTimePhrase } from "../../utils/callbackTimes";
import { formatPhone } from "../../utils/formatPhone";
import { trackFunnelEvent } from "../../utils/funnelTracking";

/**
 * The callback exit for visitors without a 4W licence or a same-state 2W licence: nothing can be
 * booked online, so we call the visitor back. The request is stored on the server only after the visitor CONFIRMS
 * ("Call me back"; nothing is sent before that), using the name and phone given at sign-up. "Not now" sends nothing and
 * keeps Continue off, so nobody is called who did not ask to be.
 *
 * After the request is noted the card asks "When's a good time to call?"; the "Done" line appears only once a time is picked.
 *
 * The Cratio lead for this request is a labelled placeholder on the SERVER (CRATIO-ANCHOR SALES_CALLBACK in
 * supabase/functions/_shared/cratioAnchors.ts); there is deliberately nothing about Cratio in the browser.
 */
export default function SalesCallbackCard({ reason, answers, phone }) {
  const { form, setForm } = useBooking();
  const [state, setState] = useState("confirm"); // confirm | sending | done | error | declined
  const [error, setError] = useState("");
  const sent = useRef("");
  const shown = formatPhone(phone);

  const send = async () => {
    setState("sending");
    setError("");
    setForm({ callbackNoted: false });
    try {
      await requestSalesCallback({ reason, answers });
      setState("done");
      setForm({ callbackNoted: true });
    } catch (e) {
      setError(e?.message || "We couldn't save your request just now. Please try again.");
      setState("error");
    }
  };

  // A new reason (the visitor changed an answer) starts again from the question; nothing is sent by itself.
  useEffect(() => {
    if (sent.current === reason) return;
    sent.current = reason;
    setState("confirm");
    setError("");
    setForm({ callbackNoted: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reason]);

  const confirm = () => {
    void trackFunnelEvent("expert_contact_requested", { cta_location: "sales_callback_confirmed", page_type: "booking" }, { target: `${reason}` });
    void send();
  };

  const picked = CALLBACK_TIMES.some((t) => t.key === form.callbackTime) ? form.callbackTime : null;

  return (
    <section className="lane-card" data-testid="sales-callback" data-reason={reason}>
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-green">
          <PhoneCall className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="lane-h3">Let's sort this on a quick call</h2>
          <p className="lane-body mt-2">
            {reason === "2w_other_state" && "Licences from other states need a few extra checks. "}
            We'll call you{shown ? ` on ${shown}` : ""} and plan your next steps together.
          </p>
          {state === "confirm" || state === "declined" ? (
            <div className="mt-4" data-testid="callback-ask">
              <p className="text-[14px] font-bold text-lane-ink">Please confirm that you want us to call you.</p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <button type="button" onClick={confirm} data-testid="callback-confirm-yes" className="lane-btn-primary lane-btn-block sm:w-auto">
                  <PhoneCall className="h-4 w-4" aria-hidden="true" /> Call me back
                </button>
                <button type="button" onClick={() => setState("declined")} data-testid="callback-confirm-no" className="lane-btn-secondary lane-btn-block sm:w-auto">
                  Not now
                </button>
              </div>
              {state === "declined" ? (
                <p className="lane-meta mt-3" role="status" data-testid="callback-declined">
                  No problem, we won't call you. You can change your answers above, or tap "Call me back" whenever you'd like us to.
                </p>
              ) : null}
            </div>
          ) : null}
          {state === "sending" ? (
            <p className="lane-meta mt-3 inline-flex items-center gap-2" data-testid="callback-sending">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Noting your request…
            </p>
          ) : null}
          {state === "done" ? (
            <div className="mt-5" data-testid="callback-time" id="callback-time">
              <h3 className="flex items-center gap-2 text-[15px] font-extrabold text-lane-ink">
                <Clock className="h-4 w-4" aria-hidden="true" /> When's a good time to call?
              </h3>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Preferred time for the call" aria-describedby={form.callbackNeedsTime && !form.callbackTime ? "callback-time-error" : undefined}>
                {CALLBACK_TIMES.map((t) => {
                  const active = form.callbackTime === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`callback-time-${t.key}`}
                      onClick={() => setForm({ callbackTime: t.key, callbackNeedsTime: false })}
                      className={`lane-option min-h-[48px] justify-center text-center ${active ? "lane-option-active" : ""}`}
                    >
                      <span className="text-[14px] font-bold text-lane-ink">{t.label}</span>
                    </button>
                  );
                })}
              </div>
              {picked ? (
                <p className="lane-note mt-3" role="status" data-testid="callback-done">
                  Done. We'll call you {callbackTimePhrase(picked)}.
                </p>
              ) : null}
              {form.callbackNeedsTime && !form.callbackTime ? (
                <p id="callback-time-error" role="alert" className="mt-2 text-[13px] text-red-600" data-testid="callback-time-error">
                  Please choose when we should call you (or pick "Any time").
                </p>
              ) : null}
            </div>
          ) : null}
          {state === "error" ? (
            <div className="mt-3 space-y-3">
              <p role="alert" className="lane-note-error" data-testid="callback-error">{error}</p>
              <button type="button" onClick={() => void send()} data-testid="callback-retry" className="lane-btn-secondary">
                <RotateCcw className="h-4 w-4" aria-hidden="true" /> Try again
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
