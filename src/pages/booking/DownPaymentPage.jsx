import { trackBack } from "../../utils/journeyEvents";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, CheckCircle2, Loader2, RotateCcw, ShieldCheck } from "lucide-react";
import BookingStepper from "../../components/booking/BookingStepper";
import { useBooking } from "../../context/BookingContext";
import { useRazorpayCheckout } from "../../hooks/useRazorpayCheckout";
import {
  confirmDpPayment,
  createDpOrder,
  formatINR,
  getDpConfig,
  getDpRequest,
  reportDpPayment,
} from "../../services/bookingApi";
import { bookingStep2Label } from "../../services/bookingSteps";
import { needsLicenceFirst } from "../../utils/serviceSelection";
import { displayCourseName } from "../../utils/courseDisplay";

/**
 * The final page (Review & Pay) when a down payment is taken: the instructor could not be assigned yet, so the customer
 * pays a down payment now and the rest once an instructor is assigned. Everything that explains the money is here:
 *
 *   - what the course costs, what is paid today, and what is left (all from the server, never from the browser);
 *   - that the down payment is returned in full if no instructor can be assigned, and otherwise adjusted in the course fee;
 *   - what they pay when the instructor is assigned.
 *
 * The payment itself is taken ONLY on this page (the popup before it only collects the preferences).
 */
const PAYMENT_PATH = "/book/down-payment";
const THANK_YOU_PATH = "/book/down-payment/thank-you";

export default function DownPaymentPage({ confirmation = false }) {
  const navigate = useNavigate();
  const { form, setForm } = useBooking();
  const { openCheckout } = useRazorpayCheckout();
  const shortageId = form.dpShortageId;

  const [data, setData] = useState(null);
  const [paymentMode, setPaymentMode] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState("");
  const [paid, setPaid] = useState(false);
  const busy = useRef(false);

  const load = async () => {
    setLoadError(null);
    try {
      const [req, cfg] = await Promise.all([getDpRequest(shortageId), getDpConfig().catch(() => null)]);
      setPaymentMode(cfg?.paymentMode ?? null);
      if (req.paymentStatus === "paid") {
        if (!confirmation) {
          navigate(THANK_YOU_PATH, { replace: true });
          return;
        }
        setPaid(true);
      } else if (confirmation) {
        navigate(PAYMENT_PATH, { replace: true });
        return;
      } else if (!req.preferencesSaved) {
        navigate("/book/schedule", { replace: true, state: { notice: "Please tell us when you'd like to learn first." } });
        return;
      }
      setData(req);
    } catch (e) {
      setLoadError(e?.message || "We couldn't load your payment details. Please try again.");
    }
  };

  useEffect(() => {
    if (!shortageId) {
      navigate("/book", { replace: true });
      return;
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shortageId, confirmation]);

  async function pay() {
    if (busy.current || !data || confirmation) return;
    busy.current = true;
    setPaying(true);
    setPayError("");
    try {
      const order = await createDpOrder(shortageId);
      if (order?.status === "paid") {
        navigate(THANK_YOU_PATH, { replace: true });
        return;
      }
      const quoteChanged = order.licenceServiceCode && (order.licenceServiceCode !== data.licenceServiceCode ||
        Number(order.quotedTotal) !== Number(data.breakdown?.courseFee));
      if (quoteChanged || Number(order.amount) !== Number(data.amount)) {
        await load();
        setPayError("Your reservation details changed. Review the updated payment summary before paying.");
        return;
      }
      let response;
      try {
        response = await openCheckout({
          key: order.key,
          orderId: order.orderId,
          amount: order.amount,
          name: "Lane Driving School",
          description: "Reservation for your driving lessons",
          prefill: order.prefill,
          mode: order.mode,
        });
      } catch (e) {
        const cancelled = e?.code === "payment_cancelled";
        reportDpPayment({
          shortageId,
          outcome: cancelled ? "cancelled" : "failed",
          razorpayOrderId: order.orderId,
          error: { code: e?.code || "", description: e?.message || "", reason: e?.code || "" },
        }).catch(() => {});
        setPayError(cancelled ? "The payment window was closed. You can try again whenever you're ready." : e?.message || "The payment didn't go through. Please try again.");
        return;
      }
      const result = await confirmDpPayment({
        shortageId,
        razorpayOrderId: response.razorpay_order_id,
        razorpayPaymentId: response.razorpay_payment_id,
        razorpaySignature: response.razorpay_signature,
      });
      if (result?.paid !== true) throw new Error("We couldn't confirm your payment yet.");
      navigate(THANK_YOU_PATH, { replace: true });
    } catch (e) {
      // The server may have captured the payment even if the browser lost the response.
      const latest = await getDpRequest(shortageId).catch(() => null);
      if (latest?.paymentStatus === "paid") {
        navigate(THANK_YOU_PATH, { replace: true });
        return;
      }
      if (e?.code === "reservation_changed" && latest) setData(latest);
      setPayError(e?.message || "We couldn't confirm your payment. If money was deducted, please don't pay again. We'll reach out to you.");
    } finally {
      busy.current = false;
      setPaying(false);
    }
  }

  const finish = () => {
    setForm({ dpShortageId: null, dpOffer: null });
    navigate("/");
  };

  if (!shortageId) return null;

  const b = data?.breakdown;
  const down = b ? formatINR(b.downPayment) : null;
  const fee = b?.courseFee != null ? formatINR(b.courseFee) : null;
  const balance = b?.balance != null ? formatINR(b.balance) : null;
  const btn = "lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto";

  return (
    <div className="lane-shell min-h-[70vh] pb-6" data-testid="dp-page">
      <div className="mx-auto w-full max-w-[1120px] px-4 py-8 sm:px-6 sm:py-12">
      <BookingStepper step={3} step2Label={bookingStep2Label(form)} />
      
      <header className="mb-6 sm:mb-8">
        <p className="lane-eyebrow">Step 3 of 3</p>
        <h1 className="lane-h1 mt-2">{paid ? "Place reserved" : "Almost in the driver's seat"}</h1>
        <p className="lane-body mt-2 max-w-2xl">
          {paid ? "Your reservation is confirmed. Thank you!" : "Here's exactly what you pay today and what happens to it."}
        </p>
      </header>

      {loadError ? (
        <div className="lane-card text-center">
          <p className="lane-body">{loadError}</p>
          <button type="button" onClick={() => void load()} className="lane-btn-secondary mt-4">
            <RotateCcw className="h-4 w-4" aria-hidden="true" /> Try again
          </button>
        </div>
      ) : !data || (confirmation && !paid) ? (
        <div className="grid place-items-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-lane-green" aria-hidden="true" />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Payment summary: all numbers come from the server */}
          <section className="lane-card" data-testid="dp-summary">
            <h2 className="lane-h3">Payment summary</h2>
            {data.course?.name ? (
              <p className="lane-meta mt-1">
                {displayCourseName(data.course.name)}
                {data.course.lessons ? ` · ${data.course.lessons} lessons` : ""}
              </p>
            ) : null}
            <dl className="mt-4 text-[14px]">
              {fee ? (
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-lane-slate">Course fee</dt>
                  <dd className="font-semibold tabular-nums text-lane-ink" data-testid="dp-fee">{fee}</dd>
                </div>
              ) : null}
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-lane-slate">{paid ? "Reservation paid" : "Reservation (pay today)"}</dt>
                <dd className="font-extrabold tabular-nums text-lane-ink" data-testid="dp-down">{down}</dd>
              </div>
              {balance ? (
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-lane-slate">Pay later, when your instructor is assigned</dt>
                  <dd className="font-semibold tabular-nums text-lane-ink" data-testid="dp-balance">{balance}</dd>
                </div>
              ) : null}
            </dl>
            <div className="mt-3 flex items-center justify-between rounded-[14px] border-[1.5px] border-lane-ink bg-lane-palelime px-4 py-3">
              <span className="font-bold text-lane-ink">{paid ? "Paid today" : "To pay today"}</span>
              <span className="text-[22px] font-extrabold tabular-nums text-lane-ink" data-testid="dp-today">{down}</span>
            </div>
          </section>

          {/* What happens to the money */}
          <section className="lane-card" data-testid="dp-terms">
            <h2 className="lane-h3 flex items-center gap-2">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" /> What happens to your {down}
            </h2>
            <ul className="mt-3 space-y-3 text-[14px] leading-[1.35] text-lane-slate">
              <li className="flex gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-lane-ink" aria-hidden="true" />
                <span>
                  <strong className="text-lane-ink">Instructor assigned:</strong> it's adjusted{balance ? `, so you pay ${balance} more.` : " against your course fee."}
                </span>
              </li>
              <li className="flex gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-lane-ink" aria-hidden="true" />
                <span>
                  <strong className="text-lane-ink">No instructor:</strong> you get the full {down} back.
                </span>
              </li>
            </ul>
          </section>

          {data.preferencesSummary && !needsLicenceFirst(form) ? (
            <section className="lane-card">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="lane-h3">Your preferences</h2>
                  <p className="lane-meta mt-1" data-testid="dp-prefs">{data.preferencesSummary}</p>
                </div>
                {!paid ? (
                  <button type="button" onClick={() => navigate("/book/schedule")} className="shrink-0 rounded-full border-[1.5px] border-lane-ink bg-white px-3 py-1 text-[12px] font-bold text-lane-ink transition hover:bg-lane-lime/40">
                    Change
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          {paid ? (
            <section className="lane-card" data-testid="dp-done">
              <p className="flex items-center gap-2 text-[15px] font-bold text-lane-ink">
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" /> Thank you. We've received your {down} reservation.
              </p>
              <p className="lane-body mt-2">We'll contact you shortly to assign your instructor and plan your lessons around the times you gave us.</p>
              {balance ? <p className="lane-body mt-2">When your instructor is assigned you pay the balance of <strong className="text-lane-ink">{balance}</strong>.</p> : null}
              <div className="mt-5">
                <button type="button" onClick={finish} className={btn}>Done</button>
              </div>
            </section>
          ) : (
            <div className="flex flex-col items-start gap-3">
              {payError ? <p role="alert" className="lane-note-error w-full">{payError}</p> : null}
              <button type="button" onClick={pay} disabled={paying} className={btn} data-testid="dp-pay">
                {paying ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                {paying ? "Processing…" : `Pay ${down} securely`}
              </button>
              <p className="lane-meta text-[12px]">Secure payments by Razorpay</p>
              {paymentMode === "test" ? <p className="text-[12px] text-lane-warm">Test payment mode: no money is charged.</p> : null}
              <button type="button" onClick={() => { void trackBack("/book/schedule"); navigate("/book/schedule"); }} disabled={paying} className="inline-flex items-center gap-1 rounded-full px-1 py-1 text-[13px] font-semibold text-lane-slate transition hover:text-lane-ink">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
              </button>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
