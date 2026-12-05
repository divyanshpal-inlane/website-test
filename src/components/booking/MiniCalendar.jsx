import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatLongDate } from "../../utils/formatDate";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

const pad = (n) => String(n).padStart(2, "0");
export const toIso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;

export { formatLongDate };

/**
 * A single-date calendar in a popover, like the learner app's start-date picker: a button that shows the chosen date
 * (or "Select a date"), a month grid with previous/next, and every date before `minDate` disabled.
 */
export default function MiniCalendar({ value, onChange, minDate, maxDate, disabled = false, buttonTestId = "start-date-button", windowNote = "" }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const base = value || minDate || toIso(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());
  const [view, setView] = useState(() => ({ y: Number(base.slice(0, 4)), m: Number(base.slice(5, 7)) - 1 }));

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const cells = useMemo(() => {
    const first = new Date(Date.UTC(view.y, view.m, 1)).getUTCDay();
    const days = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
    const out = [];
    for (let i = 0; i < first; i++) out.push(null);
    for (let d = 1; d <= days; d++) out.push(toIso(view.y, view.m, d));
    while (out.length % 7 !== 0) out.push(null);
    return out;
  }, [view]);

  const move = (delta) => {
    const t = new Date(Date.UTC(view.y, view.m + delta, 1));
    setView({ y: t.getUTCFullYear(), m: t.getUTCMonth() });
  };
  const selectable = (iso) => !((Boolean(minDate) && iso < minDate) || (Boolean(maxDate) && iso > maxDate));
  const monthHasDates = cells.some((iso) => iso && selectable(iso));
  const nextDisabled = maxDate ? toIso(view.y, view.m + 1, 1) > maxDate : false;
  const prevDisabled = minDate ? toIso(view.y, view.m, 1) <= minDate.slice(0, 8) + "01" : false;

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        disabled={disabled}
        data-testid={buttonTestId}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`h-[52px] w-full rounded-full border-[1.5px] border-lane-ink bg-white px-5 text-left text-[15px] font-semibold transition hover:bg-lane-lime/30 disabled:opacity-60 ${value ? "text-lane-ink" : "text-lane-warm"}`}
      >
        {value ? formatLongDate(value) : "Select a date"}
      </button>
      {open && (
        <div role="dialog" aria-label="Choose a start date" className="absolute left-0 z-30 mt-2 w-72 rounded-[16px] border-[1.5px] border-lane-ink bg-white p-3 shadow-sticker" data-testid="calendar">
          <div className="mb-2 flex items-center justify-between">
            <button type="button" aria-label="Previous month" disabled={prevDisabled} onClick={() => move(-1)} className="rounded-full p-1.5 text-lane-ink hover:bg-lane-inset disabled:opacity-30">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-[13px] font-bold text-lane-ink">{MONTHS[view.m]} {view.y}</span>
            <button type="button" aria-label="Next month" disabled={nextDisabled} onClick={() => move(1)} className="rounded-full p-1.5 text-lane-ink hover:bg-lane-inset disabled:opacity-30">
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-7 text-center text-[12px] text-lane-grey">
            {WEEKDAYS.map((w) => <div key={w} className="py-1">{w}</div>)}
          </div>
          <div className="grid grid-cols-7 gap-y-1 text-center">
            {cells.map((iso, i) =>
              // Only selectable dates are drawn; the others are left blank so the weekday columns still line up.
              iso === null || !selectable(iso) ? (
                <div key={iso || `e${i}`} />
              ) : (
                <button
                  key={iso}
                  type="button"
                  data-testid={`calendar-day-${iso}`}
                  aria-pressed={iso === value}
                  onClick={() => {
                    onChange(iso);
                    setOpen(false);
                  }}
                  className={`mx-auto h-9 w-9 rounded-md text-[13px] ${iso === value ? "bg-lane-green font-bold text-white" : "text-lane-ink hover:bg-lane-inset"} disabled:cursor-not-allowed disabled:text-lane-hairline disabled:hover:bg-transparent`}
                >
                  {Number(iso.slice(8, 10))}
                </button>
              ),
            )}
          </div>
          {windowNote ? <p className="mt-2 text-[11px] leading-[1.35] text-lane-grey" data-testid="calendar-window-note">{windowNote}</p> : null}
          {!monthHasDates ? (
            <p className="mt-2 text-[12px] font-semibold text-lane-ink" data-testid="calendar-no-dates">No dates available this month.</p>
          ) : null}
          <button
            type="button"
            disabled={nextDisabled}
            onClick={() => move(1)}
            data-testid="calendar-next-month"
            className="mt-2 w-full rounded-full border-[1.5px] border-lane-ink bg-white py-1.5 text-[12px] font-bold text-lane-ink hover:bg-lane-lime/30 disabled:opacity-40"
          >
            Next month →
          </button>
        </div>
      )}
    </div>
  );
}
