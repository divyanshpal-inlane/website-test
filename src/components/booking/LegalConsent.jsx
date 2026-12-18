import { Link } from "react-router-dom";

/**
 * "I agree to the Terms and Privacy Policy." with a checkbox, for the sheets that collect a visitor's details.
 * The links open in a new tab so the visitor never loses what they typed. The error (shown when they try to continue
 * without agreeing) is announced to screen readers and tied to the checkbox.
 */
export default function LegalConsent({ id, checked, onChange, error = "", disabled = false }) {
  const errId = `${id}-error`;
  const link = "font-semibold text-lane-ink underline underline-offset-2";
  return (
    <div className="mt-5" data-testid="legal-consent">
      <label htmlFor={id} className="flex min-h-[44px] cursor-pointer items-start gap-3 py-1 text-[13px] leading-[1.4] text-lane-slate">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errId : undefined}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-[2px] h-5 w-5 shrink-0 cursor-pointer accent-lane-ink"
        />
        <span>
          I agree to the Lane{" "}
          <Link to="/terms-and-conditions" target="_blank" rel="noreferrer" className={link}>
            Terms and Conditions
          </Link>{" "}
          and{" "}
          <a href="/privacy-policy" target="_blank" rel="noreferrer" className={link}>
            Privacy Policy
          </a>
          .
        </span>
      </label>
      {error ? (
        <p id={errId} role="alert" className="mt-1.5 pl-8 text-[13px] text-red-600">
          {error}
        </p>
      ) : null}
    </div>
  );
}
