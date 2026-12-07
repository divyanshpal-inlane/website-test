import { visibleInstructorName } from "../../config/journey";
import { formatClock12 } from "../../utils/formatDate";
import { useState } from "react";
import { CalendarDays, Loader2, PencilLine, X } from "lucide-react";
import { changeBookingSlot, isSlotConflict } from "../../services/bookingApi";
import BookingErrorNotice from "./BookingErrorNotice";

const fmtLesson = (l) =>
  new Date(`${l.date}T00:00:00`).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });

export default function ScheduleReview({ bookingId, heldSlots, holdMinutes, onChanged, onHoldExpired }) {
  const [editingId, setEditingId] = useState(null);
  const [candidates, setCandidates] = useState(null);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState(null);

  const sorted = [...(heldSlots || [])].sort(
    (a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time),
  );

  const openEditor = async (scheduleId) => {
    setEditingId(scheduleId);
    setCandidates(null);
    setError(null);
    setCandidatesLoading(true);
    try {
      const data = await changeBookingSlot({ bookingId, scheduleId });
      setCandidates(data?.slots || []);
    } catch (e) {
      if (e?.code === "hold_expired") {
        onHoldExpired?.(e.message);
        return;
      }
      setError(e?.message || "Couldn't load alternative times. Please try again.");
      setEditingId(null);
    } finally {
      setCandidatesLoading(false);
    }
  };

  const closeEditor = () => {
    setEditingId(null);
    setCandidates(null);
    setError(null);
  };

  const pickCandidate = async (slot) => {
    setChanging(true);
    setError(null);
    try {
      const data = await changeBookingSlot({
        bookingId,
        scheduleId: editingId,
        date: slot.date,
        start: slot.start_time,
      });
      if (Array.isArray(data?.heldSlots)) onChanged(data.heldSlots);
      closeEditor();
    } catch (e) {
      if (e?.code === "hold_expired") {
        onHoldExpired?.(e.message);
        return;
      }
      if (isSlotConflict(e)) {
        setError(e.message);
        // Refresh candidates — the picked time may have just been taken.
        const fresh = await changeBookingSlot({ bookingId, scheduleId: editingId }).catch(() => null);
        setCandidates(fresh?.slots || candidates || []);
        return;
      }
      setError(e?.message || "Couldn't change this lesson. Please try again.");
    } finally {
      setChanging(false);
    }
  };

  const byDate = new Map();
  for (const c of candidates || []) {
    if (!byDate.has(c.date)) byDate.set(c.date, []);
    byDate.get(c.date).push(c);
  }

  return (
    <section className="lane-card">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-lime">
          <CalendarDays className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="lane-eyebrow">Your schedule</p>
          <h3 className="lane-h2 mt-1">Your lessons</h3>
        </div>
      </div>
      <p className="lane-meta mt-2 mb-4">
        One trainer teaches the whole course. You can change any lesson here — the new time must
        fit the same trainer.
      </p>

      {error && <BookingErrorNotice error={error} className="mb-4" />}

      <ul className="space-y-2">
        {sorted.map((l) => {
          const editing = editingId === l.scheduleId;
          return (
            <li key={l.scheduleId} className="overflow-hidden rounded-[12px] border border-lane-hairline">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-ink text-[11px] font-bold text-white">
                    {l.lesson}
                  </span>
                  <span className="text-[13px] font-semibold text-lane-ink">
                    Lesson {l.lesson} · {fmtLesson(l)}
                  </span>
                  {/* TEMP-TEST (instructor name in slots) */}
                  {visibleInstructorName(l.instructorName) && (
                    <span className="max-w-[10rem] truncate text-[12px] text-lane-grey" title={l.instructorName}>
                      {l.instructorName}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2.5">
                  <span className="text-[13px] font-bold tabular-nums text-lane-ink">
                    {formatClock12(l.start_time)} – {formatClock12(l.end_time)}
                  </span>
                  {!editing && (
                    <button
                      type="button"
                      onClick={() => openEditor(l.scheduleId)}
                      className="inline-flex items-center gap-1 rounded-full border-[1.5px] border-lane-ink bg-white px-3 py-1 text-[11px] font-bold text-lane-ink transition hover:bg-lane-lime/40"
                    >
                      <PencilLine className="h-3.5 w-3.5" aria-hidden="true" /> Change
                    </button>
                  )}
                </span>
              </div>

              {editing && (
                <div className="border-t border-lane-hairline bg-lane-palelime px-3 py-3">
                  {candidatesLoading ? (
                    <p className="flex items-center gap-2 text-sm text-gray-500">
                      <Loader2 className="h-4 w-4 animate-spin" /> Loading alternative times…
                    </p>
                  ) : candidates && candidates.length > 0 ? (
                    <div>
                      <p className="lane-eyebrow mb-2">
                        Move this lesson to
                      </p>
                      {[...byDate.entries()].map(([date, slots]) => (
                        <div key={date} className="mb-3">
                          <p className="mb-1 text-[12px] font-semibold text-lane-ink">{fmtLesson({ date })}</p>
                          <div className="flex flex-wrap gap-2">
                            {slots.map((c) => (
                              <button
                                key={`${date}|${c.start_time}`}
                                type="button"
                                disabled={changing}
                                onClick={() => pickCandidate(c)}
                                className="flex flex-col items-center rounded-[10px] border-[1.5px] border-lane-hairline bg-white px-3 py-1.5 text-[12px] font-semibold text-lane-ink transition hover:border-lane-ink disabled:opacity-50"
                              >
                                <span>{formatClock12(c.start_time)}</span>
                                {/* TEMP-TEST (instructor name in slots) */}
                                {visibleInstructorName(c.instructorName) && (
                                  <span className="text-[10px] font-normal text-gray-500 truncate max-w-[8rem]" title={c.instructorName}>
                                    {c.instructorName}
                                  </span>
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-gray-500">
                      No alternative times are free with your trainer right now. Try again later.
                    </p>
                  )}
                  <div className="mt-3 flex items-center gap-3">
                    <button
                      type="button"
                      onClick={closeEditor}
                      className="inline-flex items-center gap-1 rounded-full px-1 py-1 text-[12px] font-bold text-lane-ink underline underline-offset-2"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" /> Cancel
                    </button>
                    {changing && (
                      <span className="flex items-center gap-1.5 text-xs text-gray-500">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Saving…
                      </span>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {typeof holdMinutes === "number" && (
        <p className="lane-meta mt-3 text-[12px]">
          Times are held for ~{holdMinutes} minutes while you pay. If the hold expires, we'll release
          the lessons and you can pick fresh times.
        </p>
      )}
    </section>
  );
}