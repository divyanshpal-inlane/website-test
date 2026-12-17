import { Link, useLocation, useNavigate } from "react-router-dom";
import { Check, ClipboardCheck, FileCheck2, MessageCircle } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { callbackTimePhrase } from "../../utils/callbackTimes";
import { formatPhone } from "../../utils/formatPhone";
import { WHATSAPP_URL } from "../../config/journey";

/**
 * The thank-you page of the callback ending (a 2-wheeler licence from another state): the request was noted and the
 * visitor chose when they would like the call. Same look as the booking-confirmed page (green hero, badge, cards).
 * What it shows comes from the page's router state, falling back to what the booking form still holds.
 */
export default function CallbackThankYouPage() {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { form } = useBooking();
  const name = String(state?.name || form?.customer?.name || "").trim();
  const phone = formatPhone(String(state?.phone || form?.customer?.phone || "").trim());
  const generalCallback = ["expert", "no_preferred_slot", "2w_other_state", "own_ll"].includes(state?.reason);
  const when = generalCallback ? null : callbackTimePhrase(state?.time || form?.callbackTime);
  const firstName = name.split(/\s+/)[0] || "";

  return (
    <div className="lane-shell min-h-[70vh] pb-10" data-testid="callback-thanks">
      <section className="bg-lane-green px-4 py-12 text-center sm:py-16">
        <span className="inline-flex -rotate-2 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 py-1.5 text-[14px] font-bold text-lane-ink shadow-sticker-sm">
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" /> Request received
        </span>
        <h1 className="lane-h1 mt-5 lg:text-[56px]">Thanks{firstName ? `, ${firstName}` : ""}! Talk soon.</h1>
        <p className="mx-auto mt-3 max-w-xl text-[15px] leading-[1.4] text-lane-ink sm:text-[16px]" data-testid="callback-thanks-details">
          {phone ? (
            <>
              We'll call you on <strong data-testid="callback-thanks-phone">{phone}</strong>
              {when ? <> <span data-testid="callback-thanks-time">{when}</span></> : ""}.
            </>
          ) : (
            <>We'll call you{when ? ` ${when}` : " shortly"}.</>
          )}
        </p>
      </section>

      <div className="mx-auto w-full max-w-[1000px] px-4 pt-8 sm:px-6 sm:pt-10">
        {generalCallback ? (
          <section className="lane-card mx-auto max-w-xl text-center">
            <h2 className="lane-h3">Please wait for our call</h2>
            <p className="lane-body mt-2">Our team will help with your questions and next steps. No booking or payment is needed now.</p>
            <Link to="/" className="lane-btn-primary lane-btn-lg mt-5">Back to home</Link>
          </section>
        ) : <>
        <div className="grid gap-4 sm:grid-cols-2">
          <section className="lane-card text-left">
            <span className="lane-roundel lane-roundel-lime h-9 w-9">
              <FileCheck2 className="h-4 w-4" aria-hidden="true" />
            </span>
            <h2 className="lane-h3 mt-3">What to keep ready</h2>
            <p className="lane-body mt-2">{(state?.reason === "no_4w_no_2w" || form.twoWheeler?.has === false) ? "An ID with your current address." : "Your two-wheeler licence (photo or card) and an ID with your current address."}</p>
          </section>
          <section className="lane-card text-left">
            <span className="lane-roundel lane-roundel-green h-9 w-9">
              <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
            </span>
            <h2 className="lane-h3 mt-3">What happens next</h2>
            <p className="lane-body mt-2">We'll check your licence, explain the car licence steps and help you pick a course.</p>
          </section>
        </div>

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button type="button" onClick={() => navigate("/courses")} className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto">
            Browse courses
          </button>
          <a href={WHATSAPP_URL} target="_blank" rel="noreferrer" data-testid="callback-whatsapp" className="lane-btn-secondary lane-btn-lg lane-btn-block inline-flex items-center justify-center gap-2 text-center sm:w-auto">
            <MessageCircle className="h-5 w-5" aria-hidden="true" /> Chat on WhatsApp
          </a>
        </div>
        <p className="mt-4 text-center">
          <Link to="/" className="text-[14px] font-bold text-lane-ink underline underline-offset-4">
            Back to home
          </Link>
        </p>
        </>}
      </div>
    </div>
  );
}
