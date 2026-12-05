import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import MiniCalendar, { formatLongDate } from "./MiniCalendar";
import { OPERATIONAL_WINDOW_DAYS, earliestStartISO } from "../../config/journey";
import { trackJourneyEvent } from "../../utils/journeyEvents";
import {
  DAYS_OF_WEEK,
  TIME_SLOTS,
  TIME_SLOT_LABELS,
  slotKey,
  toggleSlot,
} from "../../utils/priorityHoldPreferences";
import {
  changeSelection,
  emptyLearnerPrefs,
  selectionSet,
  maxStartISO,
  validateLearnerPrefs,
} from "../../utils/learnerPreferences";

function StepNumber({ n }) {
  return (
    <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-ink text-[12px] font-bold text-white" aria-hidden="true">
      {n}
    </span>
  );
}

/**
 * The learner app's onboarding questions, on one screen:
 *
 *   - When do you want to start your lessons?          (date button + calendar)
 *   - When are you available for lessons?              ("I am flexible with my time slot selection" + the
 *                                                       day x 3-hour-slot grid, fixed time column on the left)
 *   - Find my schedule
 *
 * Same wording and questions as before — only the skin changed to the funnel's
 * cream / lime / hard-shadow language.
 *
 * Controlled: `value` is the preferences object (utils/learnerPreferences), `onChange(next)` gets a new one.
 */
export default function LearnerOnboardingPreferences({ value, onChange, onSubmit, loading = false, error = null }) {
  const prefs = value || emptyLearnerPrefs();
  const set = (patch) => onChange({ ...prefs, ...patch });
  const selection = selectionSet(prefs);
  const flexible = prefs.flexible;
  // The first selectable date: the operational window keeps the next few days for our Operations team.
  const earliest = earliestStartISO();
  // "Same times on every day": picking a time on one day picks it on all seven days.
  const [applyToAll, setApplyToAll] = useState(true);
  // The date picker opens on the FIRST AVAILABLE date and that is the default: nothing to click before the times.
  useEffect(() => {
    if (!prefs.startDate || prefs.startDate < earliest) set({ startDate: earliest });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefs.startDate, earliest]);
  const pickStart = (iso) => {
    set({ startDate: iso });
    trackJourneyEvent("start_date_selected", { days_from_today: Math.round((Date.parse(iso) - Date.parse(earliestStartISO(new Date(), 0))) / 86_400_000) });
  };
  const problem = validateLearnerPrefs(prefs);

  const maxStart = maxStartISO();

  return (
    <section className="lane-card overflow-hidden p-0" data-testid="learner-prefs">
      {/* 1 · start date */}
      <div className="space-y-3 px-5 pt-5">
        <h3 className="flex items-center gap-2.5 text-[17px] font-extrabold leading-[1.35] text-lane-ink sm:text-[18px]">
          <StepNumber n={1} /> When do you want to start your lessons?
        </h3>
        <MiniCalendar
          value={prefs.startDate}
          minDate={earliest}
          maxDate={maxStart}
          disabled={loading}
          windowNote={`The next ${OPERATIONAL_WINDOW_DAYS} days are kept for our Operations team to coordinate with you. Pick a date from ${formatLongDate(earliest)}.`}
          onChange={pickStart}
        />
        <p className="text-[13px] font-semibold text-lane-ink" data-testid="first-available">
          First available slot is from {formatLongDate(earliest)}.
        </p>
        <p className="lane-meta text-[12px]" data-testid="start-date-note">
          Pick a later date if you like. Our Operations team confirms your final schedule with you.
        </p>
      </div>

      {/* 2 · availability */}
      <div className="mt-6 space-y-3 px-5">
        <h3 className="flex items-center gap-2.5 text-[17px] font-extrabold leading-[1.35] text-lane-ink sm:text-[18px]">
          <StepNumber n={2} /> When are you available for lessons?
        </h3>
        <p className="lane-meta">Set your preferences for each time slot.</p>
        <label
          htmlFor="flexible"
          className={`inline-flex cursor-pointer items-center gap-2 rounded-full border-[1.5px] border-lane-ink px-4 py-2 text-[13px] font-semibold text-lane-ink transition ${
            flexible ? "bg-lane-lime" : "bg-white hover:bg-lane-lime/30"
          }`}
        >
          <input
            type="checkbox"
            id="flexible"
            checked={flexible}
            disabled={loading}
            onChange={() => set({ flexible: !flexible })}
            className="h-4 w-4 accent-lane-ink"
            data-testid="flexible-toggle"
          />
          I am flexible with my time slot selection
        </label>
      </div>

      <div className="px-5 pt-3">
        <label htmlFor="apply-all" className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-semibold text-lane-ink">
          <input type="checkbox" id="apply-all" checked={applyToAll} disabled={loading || flexible} onChange={() => setApplyToAll((v) => !v)} className="h-4 w-4 accent-lane-ink" data-testid="apply-all-toggle" />
          Use the same times on every day
        </label>
      </div>

      <div className="px-2 py-4">
        <div className="grid grid-cols-[80px,1fr] sm:grid-cols-[128px,1fr]">
          {/* Fixed time slots column */}
          <div className="relative z-10">
            <div className="h-8" />
            <div className="mt-4 space-y-3">
              {TIME_SLOTS.map((slot) => (
                <div key={slot} className="flex h-10 items-center justify-end whitespace-nowrap pr-2 text-right text-[11px] font-medium leading-none tracking-[-0.1px] text-neutral-600 sm:h-12 sm:pr-4 sm:text-[13px] sm:tracking-normal">
                  {TIME_SLOT_LABELS[slot].replace(" - ", " – ")}
                </div>
              ))}
            </div>
          </div>

          {/* Scrollable days */}
          <div className="relative overflow-hidden sm:pr-8">
            <div className="w-full sm:overflow-x-auto">
              <div className="sm:min-w-[560px]">
                <div className="grid h-8 grid-cols-7 items-center gap-1 sm:gap-4">
                  {DAYS_OF_WEEK.map((day) => (
                    <div key={day} className="truncate text-center text-[11px] font-semibold text-lane-ink sm:text-left sm:text-[13px]"><span className="sm:hidden">{day.slice(0, 3)}</span><span className="hidden sm:inline">{day}</span></div>
                  ))}
                </div>
                <div className="mt-4 space-y-3">
                  {TIME_SLOTS.map((slot) => (
                    <div key={slot} className="grid grid-cols-7 gap-1 sm:gap-4">
                      {DAYS_OF_WEEK.map((dayName, index) => {
                        const isSelected = flexible || selection.has(slotKey(index, slot));
                        return (
                          <button
                            type="button"
                            key={`${index}-${slot}`}
                            aria-pressed={isSelected}
                            aria-label={`${dayName}, ${TIME_SLOT_LABELS[slot]}`}
                            data-testid={`cell-${index}-${slot}`}
                            onClick={() => {
                              const next = changeSelection(selection, index, slot, applyToAll);
                              set({ selection: [...next] });
                              trackJourneyEvent("time_preference_changed", { slot_count: next.size, flexible: false });
                            }}
                            disabled={loading || flexible}
                            className={`h-10 rounded-[8px] border-[1.5px] text-[13px] font-bold transition sm:h-12 sm:rounded-[10px] ${
                              isSelected
                                ? "border-lane-ink bg-lane-green text-white"
                                : "border-lane-hairline bg-white text-lane-ink hover:border-lane-ink"
                            }`}
                          >
                            {isSelected ? "✓" : ""}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="pointer-events-none absolute right-0 top-0 hidden h-full w-16 bg-gradient-to-l from-white to-transparent sm:block" />
          </div>
        </div>
      </div>

      <div className="border-t-[1.5px] border-lane-ink bg-white p-4">
        {error ? <p role="alert" className="mb-3 text-[13px] font-semibold text-red-600">{error}</p> : null}
        <button
          type="button"
          onClick={onSubmit}
          disabled={Boolean(problem) || loading}
          data-testid="find-schedule"
          className="lane-btn-primary lane-btn-lg lane-btn-block"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          {loading ? "Finding your schedule…" : "Find my schedule"}
        </button>
        {problem ? <p className="lane-meta mt-2 text-center text-[12px]">{problem}</p> : null}
      </div>
    </section>
  );
}