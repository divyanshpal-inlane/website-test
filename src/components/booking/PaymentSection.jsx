import { useState } from "react";
import { Check, ClipboardList, Loader2, Lock } from "lucide-react";
import { LANE_APP_URL } from "../../config/journey";
import { formatINR } from "../../services/bookingApi";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import BookingErrorNotice from "./BookingErrorNotice";

/**
 * UI-only (Figma "How would you like to pay?"): the payment options sit on the left; on the right a sticky rail holds
 * the order summary, what is paid today, the terms, and the pay button — so the total and the button are always next to
 * each other. Same props, state, tracking and pay handler as before.
 *
 *   leading  — optional node shown above the options (customer details / the held schedule)
 *   summary  — optional node shown at the top of the rail (the order summary)
 */
export default function PaymentSection({
  totalAmount,
  installmentMode,
  modes,
  onInstallmentChange,
  onPay,
  paying,
  error,
  payLabel,
  leading = null,
  summary = null,
}) {
  const [agreed, setAgreed] = useState(false);

  const payNow = installmentMode === "first_half" ? Math.round(totalAmount / 2) : totalAmount;
  const rest = totalAmount - Math.round(totalAmount / 2);
  const isHalfSelected = installmentMode === "first_half";

  const options = (
    <section className="lane-card">
      <p className="lane-eyebrow">Payment</p>
      <h2 className="lane-h2 mt-1">How would you like to pay?</h2>
      <p className="lane-body mt-1">You can pay the full amount now, or 50% today and the rest later.</p>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {modes.map((mode) => {
          const active = installmentMode === mode;
          const isHalf = mode === "first_half";
          return (
            <button
              key={mode}
              type="button"
              disabled={paying}
              aria-pressed={active}
              onClick={() => {
                onInstallmentChange(mode);
                // Funnel: `payment_option_selected` — the installment plan the
                // customer picked. The idempotency target is the mode itself,
                // so a customer who toggles between options produces at most
                // one row per distinct mode per session.
                void trackFunnelEvent(
                  "payment_option_selected",
                  {
                    installment_mode: mode,
                    amount: isHalf ? Math.round(totalAmount / 2) : totalAmount,
                  },
                  { target: mode },
                );
              }}
              className={`rounded-[18px] border-[1.5px] p-4 text-left transition ${
                active
                  ? "border-lane-green bg-lane-palelime shadow-sticker"
                  : "border-lane-ink bg-white shadow-sticker-sm hover:-translate-y-0.5 hover:shadow-sticker"
              } ${paying ? "cursor-not-allowed opacity-70" : ""}`}
            >
              <div className="flex items-center gap-2.5">
                <span
                  className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border-[1.5px] border-lane-ink ${
                    active ? "bg-lane-green" : "bg-white"
                  }`}
                  aria-hidden="true"
                >
                  {active ? <Check className="h-3 w-3 text-lane-ink" strokeWidth={3} /> : null}
                </span>
                <p className="text-[16px] font-extrabold text-lane-ink">{isHalf ? "50 / 50" : "Pay in full"}</p>
              </div>
              <p className="mt-3 text-[26px] font-extrabold leading-none tabular-nums text-lane-ink">
                {formatINR(isHalf ? Math.round(totalAmount / 2) : totalAmount)}
                <span className="ml-1.5 text-[13px] font-normal text-lane-grey">today</span>
              </p>
              <p className="lane-meta mt-2">
                {isHalf ? `The other ${formatINR(rest)} after your first class.` : "Nothing more to pay later."}
              </p>
            </button>
          );
        })}
      </div>

      <p className="mt-4 flex flex-wrap items-center gap-2 text-[12px] text-lane-grey">
        Secure payment with
        {["UPI", "Cards", "Netbanking"].map((m) => (
          <span key={m} className="rounded-full border-[1.2px] border-lane-ink bg-white px-2.5 py-0.5 text-[12px] font-semibold text-lane-ink">
            {m}
          </span>
        ))}
      </p>
    </section>
  );

  const rail = (
    <>
      {summary}

      <div className="lane-card-sm" data-testid="pay-today">
        <div className="flex items-center justify-between">
          <span className="text-[16px] font-extrabold text-lane-ink">Pay today</span>
          <span className="text-[22px] font-extrabold tabular-nums text-lane-ink">{formatINR(payNow)}</span>
        </div>
        {isHalfSelected ? (
          <div className="mt-2 flex items-center justify-between text-[13px] text-lane-grey">
            <span>After your first class</span>
            <span className="font-semibold tabular-nums text-lane-ink">{formatINR(rest)}</span>
          </div>
        ) : null}
      </div>

      <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[1.35] text-lane-slate">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-lane-ink"
          disabled={paying}
        />
        <span>
          I agree to the{" "}
          <a href="/terms-and-conditions" target="_blank" rel="noreferrer" className="font-semibold text-lane-ink underline underline-offset-2">
            Terms
          </a>
          ,{" "}
          <a href="/payment-policy" target="_blank" rel="noreferrer" className="font-semibold text-lane-ink underline underline-offset-2">
            Payment policy
          </a>{" "}
          and{" "}
          <a href="/refund-policy" target="_blank" rel="noreferrer" className="font-semibold text-lane-ink underline underline-offset-2">
            Refund policy
          </a>
          .
        </span>
      </label>

      {error && <BookingErrorNotice error={error} />}

      <button
        type="button"
        disabled={!agreed || paying}
        onClick={onPay}
        className="lane-btn-primary lane-btn-lg lane-btn-block"
      >
        {paying ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Processing…
          </>
        ) : (
          <>
            <Lock className="h-4 w-4" aria-hidden="true" />
            {payLabel || <>Pay securely</>}
          </>
        )}
      </button>

      <a
        href={LANE_APP_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="onboarding-button"
        className="lane-btn-secondary lane-btn-block h-auto justify-start gap-3 py-3 text-left"
      >
        <ClipboardList className="h-5 w-5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          <span className="block text-[14px] font-extrabold leading-[1.3] text-lane-ink">Onboarding form in the Lane app</span>
          <span className="block text-[12px] font-normal leading-[1.35] text-lane-grey">Fill it within 1 week for smooth classes.</span>
        </span>
      </a>
    </>
  );

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
      <div className="min-w-0 space-y-6">
        {leading}
        {options}
      </div>
      <aside className="space-y-4 lg:sticky lg:top-24" aria-label="Order summary and payment">
        {rail}
      </aside>
    </div>
  );
}
