import { useEffect, useId, useRef, useState } from "react";
import { Loader2, UserRound } from "lucide-react";
import { BookingApiError, captureFunnelEntry } from "../../services/bookingApi";
import LegalConsent from "./LegalConsent";

const NAME_RE = /^[\p{L}][\p{L} .'-]*$/u;

/** 10-digit Indian mobile from what the visitor typed (+91 / 91 / 0 prefixes are fine), or "". */
export function cleanPhone(input) {
  let d = String(input || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : "";
}

export function validateEntry({ name, phone }) {
  const errors = {};
  const n = String(name || "").trim().replace(/\s+/g, " ");
  if (n.length < 2 || n.length > 80 || !NAME_RE.test(n)) errors.name = "Please enter your name.";
  if (!cleanPhone(phone)) errors.phone = "Please enter a valid 10-digit mobile number.";
  return errors;
}

function messageFor(error) {
  if (error instanceof BookingApiError) {
    if (error.code === "request_failed" && !error.status) return "We couldn't reach the server. Check your connection and try again.";
    return error.message || "We couldn't save your details. Please try again.";
  }
  return "We couldn't save your details. Please try again.";
}

/**
 * Shown as the visitor enters the booking funnel: just a name and a mobile number. It cannot be dismissed (the
 * funnel starts once the details are in). Nothing is hidden behind it any more: prices are visible to everyone.
 * `onCaptured({ name, phone })` runs after the server has stored the lead.
 *
 * UI-only restyle: same state, validation and submit behaviour.
 */
export default function FunnelEntryGate({ open, onCaptured }) {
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
    if (!agreed) found.consent = "Please agree to the Terms and Privacy Policy to continue.";
    setErrors(found);
    setSubmitError("");
    if (Object.values(found).some(Boolean)) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      const name = values.name.trim().replace(/\s+/g, " ");
      const phone = cleanPhone(values.phone);
      await captureFunnelEntry({ name, phone }, { rotateOnConflict: true });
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

        <div className="flex items-start gap-3">
          <span className="lane-roundel lane-roundel-lime border-[1.5px] border-lane-ink">
            <UserRound className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="lane-eyebrow">Book driving lessons</p>
            <h2 id={titleId} className="lane-h2 mt-1">Let's get started</h2>
          </div>
        </div>
        <p className="lane-meta mt-3">Tell us who you are so we can help you with your booking.</p>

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
          placeholder="10-digit mobile"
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
        <p className="lane-meta mt-3 text-center text-[12px]">We use your number only to help with your booking.</p>
      </form>
    </div>
  );
}