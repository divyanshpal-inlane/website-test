import { UserRound } from "lucide-react";

/**
 * Only rendered when the slots response indicates a female instructor serves
 * the chosen area (decision: never show the option when there is none).
 *
 * UI-only restyle.
 */
export default function InstructorPreference({ available, value, onChange }) {
  if (!available) return null;

  return (
    <section className="lane-card">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-cyan">
          <UserRound className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="lane-h3">Do you have a preference?</h2>
          <p className="lane-body mt-1">
            Some learners feel more comfortable with a female instructor. Happy to arrange it.
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => onChange(false)}
          className={`rounded-full border-[1.5px] px-4 py-2 text-[14px] font-semibold transition ${
            !value
              ? "border-lane-ink bg-lane-ink text-white"
              : "border-lane-hairline bg-white text-lane-slate hover:border-lane-ink"
          }`}
        >
          No preference
        </button>
        <button
          type="button"
          onClick={() => onChange(true)}
          className={`rounded-full border-[1.5px] px-4 py-2 text-[14px] font-semibold transition ${
            value
              ? "border-lane-ink bg-lane-green text-white"
              : "border-lane-hairline bg-white text-lane-slate hover:border-lane-ink"
          }`}
        >
          Prefer a female instructor
        </button>
      </div>
    </section>
  );
}