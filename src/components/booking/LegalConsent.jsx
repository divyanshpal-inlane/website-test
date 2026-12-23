import { Link } from "react-router-dom";

const linkClass = "font-semibold text-lane-ink underline underline-offset-2";
const documents = [
  { key: "terms", title: "Terms and Conditions", path: "/terms-and-conditions", statement: "and agree to be bound by them." },
  { key: "privacy", title: "Privacy Policy", path: "/privacy-policy", statement: "and agree to its terms and acknowledge the practices relating to the collection, use, processing and handling of my personal information as described therein." },
];

export default function LegalConsent({ id, choices, onChange, errors = {}, disabled = false, compact = false }) {
  return (
    <fieldset className={compact ? "mt-3 space-y-1.5" : "mt-5 space-y-3"} data-testid="legal-consent" disabled={disabled}>
      <legend className={compact ? "text-[12px] font-semibold text-lane-ink" : "text-sm font-semibold text-lane-ink"}>Please confirm your consent to the following:</legend>
      {documents.map(({ key, title, path, statement }) => {
        const inputId = `${id}-${key}`;
        const errorId = `${inputId}-error`;
        return (
          <div key={key}>
            <div className={compact ? "flex items-start gap-2 text-[11px] leading-[1.3] text-lane-slate" : "flex min-h-[44px] items-start gap-3 py-1 text-[13px] leading-[1.4] text-lane-slate"}>
              <input
                id={inputId}
                type="checkbox"
                checked={choices[key]}
                onChange={(e) => onChange(key, e.target.checked)}
                aria-invalid={Boolean(errors[key])}
                aria-describedby={errors[key] ? errorId : undefined}
                className={compact ? "mt-0.5 h-4 w-4 shrink-0 accent-lane-ink" : "mt-0.5 h-5 w-5 shrink-0 accent-lane-ink"}
              />
              <div>
                <label htmlFor={inputId} className="cursor-pointer"><strong>Consent to {title}:</strong> I confirm that I have read and understood the {title} available on the website {statement}</label>{" "}
                <Link to={path} target="_blank" rel="noreferrer" className={linkClass}>Read the {title}</Link>
              </div>
            </div>
            {errors[key] && <p id={errorId} role="alert" className={compact ? "pl-6 text-[11px] text-red-600" : "pl-8 text-[13px] text-red-600"}>{errors[key]}</p>}
          </div>
        );
      })}
    </fieldset>
  );
}
