import { useEffect, useState } from "react";
import { Check, Loader2, Moon, Sun, Sunrise, Sunset } from "lucide-react";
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
  toggleTimeRow,
  emptyLearnerPrefs,
  selectionSet,
  maxStartISO,
  validateLearnerPrefs,
} from "../../utils/learnerPreferences";

const SLOT_ICONS = { "6-9": Sunrise, "9-12": Sun, "12-15": Sun, "15-18": Sunset, "18-21": Sunset, "21-23": Moon };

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
          <StepNumber n={1} /> When do you want to start?
        </h3>
        <MiniCalendar
          value={prefs.startDate}
          minDate={earliest}
          maxDate={maxStart}
          disabled={loading}
          windowNote="Greyed-out dates are booked or kept free so we can assign your instructor."
          onChange={pickStart}
        />
        <p className="text-[13px] font-semibold text-lane-ink" data-testid="first-available">
          Earliest start: {formatLongDate(earliest)}. Pick a later date if you like.
        </p>
      </div>

      {/* 2 · availability */}
      <div className="mt-6 space-y-3 px-5">
        <h3 className="flex items-center gap-2.5 text-[17px] font-extrabold leading-[1.35] text-lane-ink sm:text-[18px]">
          <StepNumber n={2} /> When are you free?
        </h3>
        <p className="lane-meta">Tick every time that works. More ticks, earlier start.</p>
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
          I'm free any time
        </label>
      </div>

      <div className="px-3 pb-4 pt-3 sm:px-5" data-testid="time-grid">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className="lane-meta" data-testid="grid-hint">
            Tap a time to pick it for every day. Tap a tick to remove just that day.
          </p>
          <p
            className={`text-[12px] font-bold ${flexible || selection.size ? "text-lane-ink" : "text-lane-grey"}`}
            aria-live="polite"
            data-testid="grid-summary"
          >
            {flexible ? "Free any time" : selection.size ? `${selection.size} slot${selection.size === 1 ? "" : "s"} picked` : "Nothing picked yet"}
          </p>
        </div>

        <div className={`space-y-1.5 transition-opacity ${flexible ? "opacity-50" : ""}`}>
          <div className="flex items-end gap-2">
            <div className="w-[92px] shrink-0 sm:w-[148px]" />
            <div className="grid flex-1 grid-cols-7 gap-1 sm:gap-2">
              {DAYS_OF_WEEK.map((day) => (
                <div key={day} className="text-center text-[11px] font-bold uppercase tracking-wide text-lane-grey sm:text-[12px]">
                  {day.slice(0, 3)}
                </div>
              ))}
            </div>
          </div>

          {TIME_SLOTS.map((slot) => {
            const Icon = SLOT_ICONS[slot];
            const rowFull = [0, 1, 2, 3, 4, 5, 6].every((d) => flexible || selection.has(slotKey(d, slot)));
            return (
              <div key={slot} className="flex items-center gap-2 rounded-[14px] bg-lane-inset/60 p-1 sm:p-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const next = toggleTimeRow(selection, slot);
                    set({ selection: [...next] });
                    trackJourneyEvent("time_preference_changed", { slot_count: next.size, flexible: false });
                  }}
                  disabled={loading || flexible}
                  aria-pressed={rowFull}
                  aria-label={`${TIME_SLOT_LABELS[slot]}, every day`}
                  data-testid={`row-${slot}`}
                  className="flex h-10 w-[92px] shrink-0 items-center gap-1.5 rounded-[10px] px-1.5 text-left text-[11px] font-bold leading-tight text-lane-ink transition hover:bg-white disabled:cursor-not-allowed sm:h-12 sm:w-[148px] sm:gap-2 sm:px-2.5 sm:text-[13px]"
                >
                  <Icon className="h-4 w-4 shrink-0 text-lane-grey" aria-hidden="true" />
                  <span>{TIME_SLOT_LABELS[slot]}</span>
                </button>
                <div className="grid flex-1 grid-cols-7 gap-1 sm:gap-2">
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
                          const next = changeSelection(selection, index, slot);
                          set({ selection: [...next] });
                          trackJourneyEvent("time_preference_changed", { slot_count: next.size, flexible: false });
                        }}
                        disabled={loading || flexible}
                        className={`grid h-10 place-items-center rounded-[10px] border-[1.5px] transition active:scale-95 sm:h-12 ${
                          isSelected
                            ? "border-lane-ink bg-lane-green text-white shadow-sticker-sm"
                            : "border-lane-hairline bg-white text-transparent hover:border-lane-ink"
                        }`}
                      >
                        <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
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
          {loading ? "Building your schedule…" : "Show my schedule"}
        </button>
        {problem ? <p className="lane-meta mt-2 text-center text-[12px]">{problem}</p> : null}
      </div>
    </section>
  );
}