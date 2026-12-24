import { useId, useState } from "react";
import LegalConsent from "./LegalConsent";
import { Link } from "react-router-dom";
import { Check, Loader2, Lock } from "lucide-react";
import { formatINR } from "../../services/bookingApi";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import BookingErrorNotice from "./BookingErrorNotice";
import { paymentAmounts } from "../../utils/reviewPricing";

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
  amounts,
  disabled = false,
  heldLicence = null,
  installmentMode,
  installmentLocked = false,
  savingPaymentPlan = false,
  modes,
  onInstallmentChange,
  onPay,
  paying,
  error,
  payLabel,
  leading = null,
  summary = null,
}) {
  const consentId = useId();
  const [agreed, setAgreed] = useState(false);
  const [consent, setConsent] = useState({ terms: false, privacy: false });
  const [confirmedLicence, setConfirmedLicence] = useState(null);
  const licenceConfirmed = !heldLicence || confirmedLicence === heldLicence;

  // Explicit null means Review could not verify the saved payment amounts.
  const selected = amounts === undefined ? paymentAmounts(totalAmount, installmentMode) : amounts;
  const half = selected?.mode === "first_half" ? selected : paymentAmounts(selected?.total, "first_half");
  const payNow = selected?.payNow;
  const rest = half?.dueLater;
  const displayAmount = (value) => value == null ? "—" : formatINR(value);
  const isHalfSelected = installmentMode === "first_half";

  const options = (
    <section className="lane-card">
      <p className="lane-eyebrow">Payment</p>
      <h2 className="lane-h2 mt-1">How do you want to pay?</h2>
      <p className="lane-body mt-1">
        {installmentLocked
          ? "Your payment plan is saved for this booking. You can retry payment with this plan. Contact our team if you need to change it."
          : "Choose an available payment option before confirming your booking."}
      </p>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {modes.map((mode) => {
          const active = installmentMode === mode;
          const isHalf = mode === "first_half";
          return (
            <button
              key={mode}
              type="button"
              disabled={paying || installmentLocked || savingPaymentPlan}
              aria-pressed={active}
              onClick={async () => {
                if (await onInstallmentChange(mode) === false) return;
                // Funnel: `payment_option_selected` — the installment plan the
                // customer picked. The idempotency target is the mode itself,
                // so a customer who toggles between options produces at most
                // one row per distinct mode per session.
                void trackFunnelEvent(
                  "payment_option_selected",
                  {
                    installment_mode: mode,
                    amount: isHalf ? half?.payNow : totalAmount,
                  },
                  { target: mode },
                );
              }}
              className={`rounded-[18px] border-[1.5px] p-4 text-left transition ${
                active
                  ? "border-lane-green bg-lane-palelime shadow-sticker"
                  : "border-lane-ink bg-white shadow-sticker-sm hover:-translate-y-0.5 hover:shadow-sticker"
              } ${paying || installmentLocked || savingPaymentPlan ? "cursor-not-allowed opacity-70" : ""}`}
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
                <p className="text-[16px] font-extrabold text-lane-ink">{isHalf ? "Pay half now" : "Pay in full"}</p>
              </div>
              <p className="mt-3 text-[26px] font-extrabold leading-none tabular-nums text-lane-ink">
                {displayAmount(isHalf ? half?.payNow : selected?.total)}
                <span className="ml-1.5 text-[13px] font-normal text-lane-grey">today</span>
              </p>
              <p className="lane-meta mt-2">
                {isHalf ? `${displayAmount(rest)} after your first lesson.` : "Nothing more to pay later."}
              </p>
            </button>
          );
        })}
      </div>

      <p className="mt-4 text-[12px] text-lane-grey" aria-live="polite">
        {savingPaymentPlan ? "Saving your payment choice…" : "Secure payment with UPI, cards or netbanking"}
      </p>
    </section>
  );

  const rail = (
    <>
      {summary}

      <div className="lane-card-sm" data-testid="pay-today">
        <div className="flex items-center justify-between">
          <span className="text-[16px] font-extrabold text-lane-ink">Pay today</span>
          <span className="text-[22px] font-extrabold tabular-nums text-lane-ink">{displayAmount(payNow)}</span>
        </div>
        {isHalfSelected ? (
          <div className="mt-2 flex items-center justify-between text-[13px] text-lane-grey">
            <span>After your first lesson</span>
            <span className="font-semibold tabular-nums text-lane-ink">{displayAmount(rest)}</span>
          </div>
        ) : null}
      </div>

      <LegalConsent id={consentId} choices={consent} disabled={paying}
        onChange={(key, checked) => setConsent((prev) => ({ ...prev, [key]: checked }))} />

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
          <Link to="/payment-policy" target="_blank" rel="noreferrer" className="font-semibold text-lane-ink underline underline-offset-2">
            Payment policy
          </Link>{" "}
          and{" "}
          <Link to="/refund-policy" target="_blank" rel="noreferrer" className="font-semibold text-lane-ink underline underline-offset-2">
            Refund policy
          </Link>
          .
        </span>
      </label>

      {heldLicence && (
        <label className="flex min-h-[44px] cursor-pointer items-start gap-2 text-[13px] leading-[1.35] text-lane-slate">
          <input
            type="checkbox"
            checked={licenceConfirmed}
            onChange={(e) => setConfirmedLicence(e.target.checked ? heldLicence : null)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-lane-ink"
            disabled={paying}
            required
            data-testid="licence-validity-confirmation"
          />
          <span>I confirm that my {heldLicence} will stay valid from my first lesson through my last.</span>
        </label>
      )}

      {error && <BookingErrorNotice error={error} />}

      <button
        type="button"
        disabled={!agreed || !consent.terms || !consent.privacy || !licenceConfirmed || paying || savingPaymentPlan || disabled || !selected}
        onClick={onPay}
        className="lane-btn-primary lane-btn-lg lane-btn-block"
      >
        {paying ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {payLabel ? "Holding your lessons…" : "Processing…"}
          </>
        ) : (
          <>
            <Lock className="h-4 w-4" aria-hidden="true" />
            {payLabel || (selected ? <>Pay {formatINR(payNow)} securely</> : "Pay securely")}
          </>
        )}
      </button>
      {!payLabel ? <p className="lane-meta text-center text-[12px]" data-testid="pay-note">We confirm your lessons as soon as your payment goes through.</p> : null}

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
