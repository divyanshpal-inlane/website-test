import {
  DAYS_OF_WEEK,
  DAYS_SHORT,
  TIME_SLOTS,
  TIME_SLOT_LABELS,
  TIME_SLOT_SHORT_LABELS,
  slotKey,
  summarisePreferences,
} from "../../utils/priorityHoldPreferences";

/**
 * "Which days and times work for you?" — the same grid the learner app uses for onboarding preferences:
 * 7 days x 7 time bands, plus a flexible option that means "any day, any time".
 *
 * Controlled: the parent owns `selection` (a Set of "day-timeSlot" keys) and `flexible`.
 * Each cell is a toggle button (aria-pressed) labelled "Thursday, 3 PM - 6 PM". A day header or a time
 * band header selects the whole day / band, and clears it when it is already full.
 */
export default function SlotPreferenceGrid({
  selection,
  flexible,
  onToggleSlot,
  onToggleDay,
  onToggleBand,
  onFlexibleChange,
  disabled = false,
}) {
  const summary = summarisePreferences(selection, flexible);
  const hasAny = flexible || selection.size > 0;

  return (
    <div>
      <label
        className={`flex items-center gap-3 rounded-xl border p-3 text-sm cursor-pointer ${
          flexible ? "border-[#00ce84] bg-[#00ce84]/10" : "border-gray-200 bg-white"
        }`}
      >
        <input
          type="checkbox"
          className="h-4 w-4 accent-[#00ce84]"
          checked={flexible}
          disabled={disabled}
          onChange={(e) => onFlexibleChange(e.target.checked)}
        />
        <span>
          <span className="font-semibold text-gray-900">I'm flexible</span>
          <span className="block text-gray-500">Any day, any time works for me.</span>
        </span>
      </label>

      <div className={`mt-4 overflow-x-auto ${flexible ? "opacity-50" : ""}`} aria-disabled={flexible}>
        <table className="w-full table-fixed border-separate border-spacing-1 text-xs">
          <caption className="sr-only">Days and times that work for you</caption>
          <thead>
            <tr>
              <th scope="col" className="w-[3.7rem] text-left font-medium text-gray-400 sm:w-24">
                <span className="sr-only">Time of day</span>
              </th>
              {DAYS_SHORT.map((short, day) => (
                <th key={short} scope="col" className="p-0">
                  <button
                    type="button"
                    disabled={disabled || flexible}
                    onClick={() => onToggleDay(day)}
                    aria-label={`Select all of ${DAYS_OF_WEEK[day]}`}
                    className="w-full rounded-md py-1 font-semibold text-gray-600 hover:bg-gray-100 disabled:hover:bg-transparent"
                  >
                    {short}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {TIME_SLOTS.map((timeSlot) => (
              <tr key={timeSlot}>
                <th scope="row" className="p-0 text-left">
                  <button
                    type="button"
                    disabled={disabled || flexible}
                    onClick={() => onToggleBand(timeSlot)}
                    aria-label={`Select ${TIME_SLOT_LABELS[timeSlot]} on every day`}
                    className="w-full rounded-md px-1 py-1.5 text-left font-medium leading-tight text-gray-600 hover:bg-gray-100 disabled:hover:bg-transparent"
                  >
                    <span className="sm:hidden" aria-hidden="true">{TIME_SLOT_SHORT_LABELS[timeSlot]}</span>
                    <span className="hidden sm:inline" aria-hidden="true">{TIME_SLOT_LABELS[timeSlot]}</span>
                  </button>
                </th>
                {DAYS_OF_WEEK.map((dayName, day) => {
                  const on = flexible || selection.has(slotKey(day, timeSlot));
                  return (
                    <td key={dayName} className="p-0">
                      <button
                        type="button"
                        disabled={disabled || flexible}
                        aria-pressed={on}
                        aria-label={`${dayName}, ${TIME_SLOT_LABELS[timeSlot]}`}
                        onClick={() => onToggleSlot(day, timeSlot)}
                        className={`h-9 w-full rounded-md border transition ${
                          on
                            ? "border-[#00ce84] bg-[#00ce84] text-white"
                            : "border-gray-200 bg-white text-transparent hover:border-[#00ce84]"
                        }`}
                      >
                        <span aria-hidden="true">✓</span>
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="mt-3 min-h-[1.25rem] text-sm text-gray-600" aria-live="polite">
        {hasAny ? (
          <>
            <span className="font-medium text-gray-900">You picked:</span> {summary}
          </>
        ) : (
          "Tap the days and times that work for you."
        )}
      </p>
    </div>
  );
}
