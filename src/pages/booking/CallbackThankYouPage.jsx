import { Link, useLocation, useNavigate } from "react-router-dom";
import { Check, Clock, PhoneCall } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { callbackTimeLabel } from "../../utils/callbackTimes";

/**
 * The thank-you page of the Sales-callback ending (a 2-wheeler licence from another state): the request was noted and the
 * visitor chose when they would like the call. Same look as the booking-confirmed page (green hero, badge, cards).
 * What it shows comes from the page's router state, falling back to what the booking form still holds.
 */
export default function CallbackThankYouPage() {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { form } = useBooking();
  const name = String(state?.name || form?.customer?.name || "").trim();
  const phone = String(state?.phone || form?.customer?.phone || "").trim();
  const time = callbackTimeLabel(state?.time || form?.callbackTime);
  const firstName = name.split(/\s+/)[0] || "";

  return (
    <div className="lane-shell min-h-[70vh] pb-10" data-testid="callback-thanks">
      <section className="bg-lane-green px-4 py-12 text-center sm:py-16">
        <span className="inline-flex -rotate-2 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 py-1.5 text-[14px] font-bold text-lane-ink shadow-sticker-sm">
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" /> Request received
        </span>
        <h1 className="lane-h1 mt-5 lg:text-[56px]">Thanks{firstName ? `, ${firstName}` : ""}!</h1>
        <p className="mx-auto mt-3 max-w-xl text-[15px] leading-[1.4] text-lane-ink sm:text-[16px]">
          Our Sales team will call you{time ? " in your preferred time" : " shortly"}.
        </p>
      </section>

      <div className="mx-auto w-full max-w-[1000px] px-4 pt-8 sm:px-6 sm:pt-10">
        <section className="lane-card text-left" data-testid="callback-thanks-details">
          <p className="lane-eyebrow">Your callback</p>
          <ul className="mt-4 space-y-3 text-[15px] leading-[1.35] text-lane-ink">
            {phone ? (
              <li className="flex items-start gap-3">
                <span className="lane-roundel lane-roundel-green h-9 w-9 shrink-0">
                  <PhoneCall className="h-4 w-4" aria-hidden="true" />
                </span>
                <span>
                  We'll call you on <strong data-testid="callback-thanks-phone">{phone}</strong>.
                </span>
              </li>
            ) : null}
            {time ? (
              <li className="flex items-start gap-3">
                <span className="lane-roundel lane-roundel-lime h-9 w-9 shrink-0">
                  <Clock className="h-4 w-4" aria-hidden="true" />
                </span>
                <span>
                  Preferred time: <strong data-testid="callback-thanks-time">{time}</strong>
                </span>
              </li>
            ) : null}
          </ul>
          <p className="lane-body mt-4">
            We'll go through your two-wheeler licence with you personally and help you get started with your four-wheeler licence and classes.
          </p>
        </section>

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button type="button" onClick={() => navigate("/courses")} className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto">
            Browse our courses
          </button>
          <Link to="/" className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto">
            Back to home
          </Link>
        </div>
      </div>
    </div>
  );
}
