import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Clock, Loader2, PhoneCall, RotateCcw } from "lucide-react";
import { requestSalesCallback } from "../../services/bookingApi";
import { useBooking } from "../../context/BookingContext";
import { CALLBACK_TIMES } from "../../utils/callbackTimes";

/**
 * The end of ONE branch of page 1 (no 4W licence, and a 2W LL/DL from another state): nothing can be
 * booked online, so the Sales team calls the visitor back. The request is stored on the server as soon as this card
 * appears (once per session and reason: asking again is harmless), using the name and phone given at sign-up.
 *
 * The Cratio lead for this request is a labelled placeholder on the SERVER (CRATIO-ANCHOR SALES_CALLBACK in
 * supabase/functions/_shared/cratioAnchors.ts); there is deliberately nothing about Cratio in the browser.
 */
export default function SalesCallbackCard({ reason, answers, phone }) {
  const { form, setForm } = useBooking();
  const [state, setState] = useState("sending"); // sending | done | error
  const [error, setError] = useState("");
  const sent = useRef("");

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

  useEffect(() => {
    if (sent.current === reason) return;
    sent.current = reason;
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reason]);

  return (
    <section className="lane-card" data-testid="sales-callback" data-reason={reason}>
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-green">
          {state === "done" ? <CheckCircle2 className="h-5 w-5" aria-hidden="true" /> : <PhoneCall className="h-5 w-5" aria-hidden="true" />}
        </span>
        <div className="min-w-0">
          <h2 className="lane-h3">Our Sales team will call you</h2>
          <p className="lane-body mt-2">
            We'd like to go through your two-wheeler licence with you personally, so our Sales team will call you.
            {phone ? ` We have your number (${phone}).` : ""}
          </p>
          {state === "sending" ? (
            <p className="lane-meta mt-3 inline-flex items-center gap-2" data-testid="callback-sending">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Noting your request…
            </p>
          ) : null}
          {state === "done" ? (
            <p className="lane-note mt-3" data-testid="callback-done">
              All set! We've noted your request and our team will call you shortly.
            </p>
          ) : null}
          {state === "done" ? (
            <div className="mt-5" data-testid="callback-time" id="callback-time">
              <h3 className="flex items-center gap-2 text-[15px] font-extrabold text-lane-ink">
                <Clock className="h-4 w-4" aria-hidden="true" /> When should we call you?
              </h3>
              <p className="lane-meta mt-1">Pick the time that suits you best. Our team will call you in that window.</p>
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
              <button type="button" onClick={() => void send()} className="lane-btn-secondary">
                <RotateCcw className="h-4 w-4" aria-hidden="true" /> Try again
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
