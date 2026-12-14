import { useEffect, useId, useRef, useState } from "react";
import { Loader2, UserRound, X } from "lucide-react";
import { BookingApiError, captureFunnelEntry } from "../../services/bookingApi";
import LegalConsent from "./LegalConsent";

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
export default function FunnelEntryGate({open, pickup, onCaptured, onClose }) {
  const titleId = useId();
  const nameRef = useRef(null);
  const inFlight = useRef(false);
  const [values, setValues] = useState({ name: "", phone: "" });
  const [errors, setErrors] = useState({});
  const [agreed, setAgreed] = useState(false);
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
    const found = validateEntry(values);
    // The visitor agrees to the Terms and Privacy Policy before their details are taken.
    if (!agreed) found.consent = "Please tick the box to continue";
    setErrors(found);
    setSubmitError("");
    if (Object.values(found).some(Boolean)) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      const name = values.name.trim().replace(/\s+/g, " ");
      const phone = cleanPhone(values.phone);
      await captureFunnelEntry({ name, phone, pickup }, { rotateOnConflict: true });
      onCaptured({ name, phone });
    } catch (error) {
      setSubmitError(messageFor(error));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const field = "lane-input mt-1";

  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[2px]" aria-hidden="true" />
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={submit}
        noValidate
        className="relative w-full rounded-t-[28px] border-[1.5px] border-lane-ink bg-white p-6 shadow-xl sm:max-w-md sm:rounded-[28px]"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-lane-hairline" aria-hidden="true" />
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
            <p className="lane-eyebrow">Book driving lessons</p>
            <h2 id={titleId} className="lane-h2 mt-1">Let's get you on the road</h2>
          </div>
        </div>
        <p className="lane-meta mt-3">Just your name and number. We'll only use them for your booking.</p>

        <label htmlFor={`${titleId}-name`} className="mt-5 block text-[13px] font-bold text-lane-ink">Full name</label>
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

        <label htmlFor={`${titleId}-phone`} className="mt-4 block text-[13px] font-bold text-lane-ink">Mobile number</label>
        <input
          id={`${titleId}-phone`}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          placeholder="10-digit mobile number"
          value={values.phone}
          disabled={submitting}
          aria-invalid={Boolean(errors.phone)}
          onChange={(e) => setValues((v) => ({ ...v, phone: e.target.value }))}
          className={`${field} ${errors.phone ? "lane-input-error" : ""}`}
        />
        {errors.phone ? <p className="mt-1 text-[13px] text-red-600">{errors.phone}</p> : null}

        <LegalConsent
          id={`${titleId}-consent`}
          checked={agreed}
          disabled={submitting}
          error={errors.consent || ""}
          onChange={(v) => {
            setAgreed(v);
            if (v && errors.consent) setErrors((prev) => ({ ...prev, consent: undefined }));
          }}
        />

        {submitError ? <p role="alert" className="lane-note-error mt-4">{submitError}</p> : null}

        <button
          type="submit"
          disabled={submitting}
          className="lane-btn-primary lane-btn-lg lane-btn-block mt-6"
        >
          {submitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          {submitting ? "Saving..." : "Continue"}
        </button>
      </form>
    </div>
  );
}