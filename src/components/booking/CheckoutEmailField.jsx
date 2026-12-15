import { useId, useRef, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import FunnelOtpStep from "./FunnelOtpStep";

import { normalizeCheckoutEmail } from "../../utils/entryValidation";

export default function CheckoutEmailField({ value, onChange, requireVerification, verified, onVerified }) {
  const id = useId();
  const input = useRef(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const email = normalizeCheckoutEmail(value);

  function begin() {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setError("Enter a valid email address first.");
      input.current?.focus();
      return;
    }
    setError("");
    setChecking(true);
  }

  return (
    <div className="space-y-2">
      <label htmlFor={`${id}-email`} className="block text-[13px] font-bold text-lane-ink">Email</label>
      <input ref={input} id={`${id}-email`} type="email" autoComplete="email" maxLength={200} value={value ?? ""}
        onChange={(event) => { setChecking(false); setError(""); onChange(event.target.value); }}
        aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined}
        className="lane-input" />
      {error && <p id={`${id}-error`} className="lane-note-error" role="alert">{error}</p>}
      {requireVerification && (verified ? (
        <p className="flex items-center gap-2 text-sm font-semibold text-lane-ink" role="status"><CheckCircle2 className="h-4 w-4 text-lane-green" aria-hidden="true" /> Email verified</p>
      ) : checking ? (
        <FunnelOtpStep id={id} channel="email" destination={email}
          onEdit={() => { setChecking(false); input.current?.focus(); }}
          onVerified={() => { onVerified(email); setChecking(false); }} />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={begin} className="lane-btn-secondary">Verify email</button>
          <p className="lane-meta">Required before payment.</p>
        </div>
      ))}
    </div>
  );
}
