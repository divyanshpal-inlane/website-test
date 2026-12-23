import { useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, Loader2, UserRound, X } from "lucide-react";
import { BookingApiError, captureFunnelEntry } from "../../services/bookingApi";
import LegalConsent from "./LegalConsent";
import PhoneInput from "./PhoneInput";
import FunnelOtpStep from "./FunnelOtpStep";

import { resetFunnelSession } from "../../utils/funnelTracking";

import { cleanPhone, phoneError, validateEntry } from "../../utils/entryValidation";

// (the checks live in utils/entryValidation.js; re-exported here for the pages that already import them from this file)
export { cleanPhone, phoneError, validateEntry };

function messageFor(error) {
  if (error instanceof BookingApiError) {
    if (error.code === "request_failed" && !error.status) return "We couldn't reach the server. Check your connection and try again.";
    return error.message || "We couldn't save your details. Please try again.";
  }
  return "We couldn't save your details. Please try again.";
}

/**
 * Shown as the visitor enters the booking funnel: just a name and a mobile number. The close button (when the page gives
 * `onClose`) takes the visitor back to the home page with their typed place kept; "Start learning" opens this window again. No lead
 * is made until a valid number is submitted. Nothing is hidden behind it any more: prices are visible to everyone.
 * `onCaptured({ name, phone })` runs after the server has stored the lead.
 *
 * UI-only restyle: same state, validation and submit behaviour.
 */
export default function FunnelEntryGate({ open, pickup, onCaptured, onClose, verifyContacts = false, initialValues }) {
  const titleId = useId();
  const nameRef = useRef(null);
  const inFlight = useRef(false);
  const [values, setValues] = useState(() => ({ name: initialValues?.name ?? "", phone: initialValues?.phone ?? "" }));
  const [step, setStep] = useState("details");
  const edit = () => { setStep("details"); setSubmitError(""); };
  const [errors, setErrors] = useState({});
  const [consent, setConsent] = useState({ terms: false, privacy: false });
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => nameRef.current?.focus(), 0);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      clearTimeout(t);
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;

  const submit = async (e) => {
    e.preventDefault();
    if (inFlight.current) return;
    if (step === "phone") return;
    const found = validateEntry(values);
    // The visitor agrees to the Terms and Privacy Policy before their details are taken.
    if (!consent.terms) found.terms = "Please confirm the Terms and Conditions to continue.";
    if (!consent.privacy) found.privacy = "Please confirm the Privacy Policy to continue.";
    setErrors(found);
    setSubmitError("");
    if (Object.values(found).some(Boolean)) return;
    if (verifyContacts && step === "details") { setStep("phone"); return; }
    inFlight.current = true;
    setSubmitting(true);
    try {
      const name = values.name.trim().replace(/\s+/g, " ");
      const phone = cleanPhone(values.phone);
      await captureFunnelEntry({ name, phone, pickup }, { rotateOnConflict: !verifyContacts });
      await onCaptured({ name, phone });
    } catch (error) {
      if (verifyContacts && error?.code === "session_identity_conflict") {
        resetFunnelSession();
        setStep("details");
        setSubmitError("Please verify your details again to start a new booking session.");
      } else {
        if (error?.code === "phone_otp_required") setStep("details");
        setSubmitError(messageFor(error));
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const field = "lane-input mt-1 !h-[46px]";

  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[2px]" aria-hidden="true" />
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !submitting) onClose?.();
          if (event.key !== "Tab") return;
          const controls = [...event.currentTarget.querySelectorAll("button:not(:disabled), input:not(:disabled), a[href]")];
          if (!controls.length) return;
          if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
          else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
        }}
        noValidate
        className="relative max-h-[100dvh] w-full overflow-y-auto rounded-t-[28px] border-[1.5px] border-lane-ink bg-white p-3 shadow-xl sm:max-h-[92dvh] sm:max-w-md sm:rounded-[28px] sm:p-6"
      >
        <div className="mx-auto mb-2 hidden h-1 w-10 rounded-full bg-lane-hairline sm:block" aria-hidden="true" />
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
            data-testid="entry-close"
            className="absolute right-4 top-4 rounded-full p-1.5 text-lane-ink hover:bg-lane-inset disabled:opacity-50"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        ) : null}

        <div className="flex items-start gap-3">
          <span className="lane-roundel lane-roundel-lime border-[1.5px] border-lane-ink">
            <UserRound className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="lane-eyebrow hidden sm:block">Book driving lessons</p>
            <h2 id={titleId} className="lane-h2 mt-1 text-[20px] sm:text-[22px]">{step === "details" ? "Let's get you on the road" : step === "ready" ? "You’re verified" : "Verify your details"}</h2>
          </div>
        </div>
        {verifyContacts && <p className="lane-meta mt-2">{step === "details" ? "Step 1 of 2 · Contact details" : "Step 2 of 2 · WhatsApp verification"}</p>}
        {step === "details" && <>
        <p className="lane-meta mt-1.5">{verifyContacts ? "We’ll send a WhatsApp code to verify your number. You can add your email at checkout." : "Just your name and number. We'll only use them for your booking."}</p>

        <label htmlFor={`${titleId}-name`} className="mt-3 block text-[13px] font-bold text-lane-ink">Full name</label>
        <input
          id={`${titleId}-name`}
          ref={nameRef}
          type="text"
          autoComplete="name"
          placeholder="First and last name"
          value={values.name}
          disabled={submitting}
          aria-invalid={Boolean(errors.name)}
          onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))}
          className={`${field} ${errors.name ? "lane-input-error" : ""}`}
        />
        {errors.name ? <p className="mt-1 text-[13px] text-red-600">{errors.name}</p> : null}

        <label htmlFor={`${titleId}-phone`} className="mt-3 block text-[13px] font-bold text-lane-ink">Mobile number</label>
        <PhoneInput
          id={`${titleId}-phone`}
          value={values.phone}
          disabled={submitting}
          aria-invalid={Boolean(errors.phone)}
          onChange={(phone) => setValues((v) => ({ ...v, phone }))}
          className={`${field} ${errors.phone ? "lane-input-error" : ""}`}
        />
        {errors.phone ? <p className="mt-1 text-[13px] text-red-600">{errors.phone}</p> : null}

        <LegalConsent
          compact
          id={`${titleId}-consent`}
          choices={consent}
          disabled={submitting}
          errors={errors}
          onChange={(key, checked) => {
            setConsent((prev) => ({ ...prev, [key]: checked }));
            if (checked) setErrors((prev) => ({ ...prev, [key]: undefined }));
          }}
        />

        </>}
        {submitError ? <p role="alert" className="lane-note-error mt-4">{submitError}</p> : null}
        {step === "phone" && <FunnelOtpStep id={titleId} channel="phone"
          destination={cleanPhone(values.phone)}
          onEdit={edit} onVerified={() => setStep("ready")} />}
        {step === "ready" && <p className="mt-3 flex items-center gap-2 text-sm font-semibold text-lane-ink" role="status"><CheckCircle2 className="h-4 w-4 text-lane-green" aria-hidden="true" /> Mobile number verified</p>}

        {(step === "details" || step === "ready") && (
          <div className={step === "ready" ? "mt-4 pb-1" : "sticky bottom-0 z-20 -mx-3 -mb-3 mt-3 border-t border-lane-hairline bg-white px-3 pb-3 pt-2 sm:-mx-6 sm:-mb-6 sm:px-6 sm:pb-5"}>
            <button
              type="submit"
              disabled={submitting}
              className="lane-btn-primary lane-btn-lg lane-btn-block !h-[48px]"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              {submitting ? "Saving…" : verifyContacts && step === "details" ? "Continue to verification" : "Continue"}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}