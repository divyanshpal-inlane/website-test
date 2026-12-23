import { visibleInstructorName } from "../../config/journey";
import { useMemo, useState } from "react";
import { ChevronDown, Loader2, Clock, X } from "lucide-react";
import BookingErrorNotice from "./BookingErrorNotice";
import { formatClock12 } from "../../utils/formatDate";

const fmtLesson = (l) =>
  new Date(`${l.date}T00:00:00`).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });

const fmtDay = (date) =>
  new Date(`${date}T00:00:00`).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });

/**
 * The free times for the lesson being changed, grouped by date. Every date is a closed dropdown row (weekday, date, how many
 * times); the customer opens the ones they want, any number at once. Keyed by the lesson being edited by the parent, so it
 * starts closed again for the next lesson.
 */
function CandidateDates({ dates, lessonNo, onPick, onCancel }) {
  const [open, setOpen] = useState(() => new Set());
  // A time chip only selects; "Use this time" applies it.
  const [chosen, setChosen] = useState(null);
  const toggle = (date) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
  return (
    <div className="space-y-2" data-testid="candidate-dates">
      <p className="lane-eyebrow">Pick a new time for Lesson {lessonNo}</p>
      <ul className="space-y-2">
        {dates.map((d) => {
          const isOpen = open.has(d.date);
          const panelId = `cand-${lessonNo}-${d.date}`;
          const outside = d.slots.filter((s) => s.inPreference === false).length;
          return (
            <li key={d.date} className="overflow-hidden rounded-[12px] border-[1.5px] border-lane-ink bg-white" data-testid={`candidate-date-${d.date}`}>
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={panelId}
                onClick={() => toggle(d.date)}
                data-testid={`candidate-toggle-${d.date}`}
                className="flex min-h-[48px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition hover:bg-lane-lime/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-lane-ink"
              >
                <span className="min-w-0">
                  <span className="block text-[14px] font-extrabold text-lane-ink">{fmtDay(d.date)}</span>
                  <span className="block text-[12px] text-lane-grey">
                    {d.slots.length} {d.slots.length === 1 ? "time" : "times"} free
                    {outside > 0 && outside < d.slots.length ? ` (${outside} outside your chosen hours)` : ""}
                    {outside > 0 && outside === d.slots.length ? " (outside your chosen hours)" : ""}
                  </span>
                </span>
                <ChevronDown className={`h-5 w-5 shrink-0 text-lane-ink transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`} aria-hidden="true" />
              </button>
              {isOpen ? (
                <div id={panelId} role="region" aria-label={`Times on ${fmtDay(d.date)}`} className="border-t-[1.5px] border-lane-ink bg-lane-palelime px-3 py-3" data-testid={`candidate-panel-${d.date}`}>
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
                    {d.slots.map((s) => (
                      <button
                        key={`${s.date}|${s.start}`}
                        type="button"
                        aria-pressed={chosen?.date === s.date && chosen?.start === s.start}
                        data-testid={`candidate-time-${s.date}-${s.start}`}
                        onClick={() => setChosen(s)}
                        className="flex flex-col items-center justify-center gap-0.5 rounded-[10px] border-[1.5px] border-lane-hairline bg-white px-2 py-2.5 text-[12px] font-semibold text-lane-ink transition hover:border-lane-ink hover:bg-lane-lime/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-lane-ink"
                      >
                        <span className="flex items-center gap-1">
                          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                          {formatClock12(s.start)}
                        </span>
                        {s.inPreference === false ? <span className="text-[10px] font-medium text-[#6B5320]">Outside your chosen hours</span> : null}
                        {/* TEMP-TEST (instructor name in slots) */}
                        {visibleInstructorName(s.instructorName) && (
                          <span className="max-w-full truncate text-[10px] font-normal text-lane-grey" title={s.instructorName}>
                            {s.instructorName}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" disabled={!chosen} onClick={() => chosen && onPick(lessonNo, chosen)} data-testid="candidate-use" className="lane-btn-primary">
          Use this time
        </button>
        <button type="button" onClick={onCancel} data-testid="candidate-cancel" className="lane-btn-secondary">
          Cancel
        </button>
      </div>
    </div>
  );
}

// UI-only restyle: same props, state and handlers.
export default function CoursePlanList({
  lessons,
  loading,
  error,
  title,
  slotDurationMinutes,
  editingLesson,
  candidateSlots,
  candidateLoading,
  candidateError,
  onChangeLesson,
  onPickCandidate,
  onCancelEdit,
  disableEditLesson = null,
  // The class scheduler chooses the whole plan, so single lessons are not editable there.
  editable = true,
  // Why the plan is not entirely in the customer's preferred times (null in the normal case).
  notice = null,
  // Shown under the list and its note ("Times don't work? We'll call you").
  children = null,
}) {
  const candidateDates = useMemo(() => {
    const seen = [];
    for (const s of candidateSlots || []) {
      if (!seen.some((d) => d.date === s.date)) {
        seen.push({ date: s.date, day: s.day, slots: [] });
      }
      seen.find((d) => d.date === s.date).slots.push(s);
    }
    return seen;
  }, [candidateSlots]);

  if (loading) {
    return (
      <section className="lane-card">
        <h3 className="lane-h3 mb-3">{title || "Your schedule"}</h3>
        <div className="flex items-center gap-2 text-[13px] text-lane-grey">
          <Loader2 className="h-4 w-4 animate-spin text-lane-green" aria-hidden="true" /> Building your schedule…
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="lane-card">
        <h3 className="lane-h3 mb-2">{title || "Your schedule"}</h3>
        <BookingErrorNotice error={error} />
      </section>
    );
  }

  if (!lessons || lessons.length === 0) return null;

  return (
    <section className="lane-card">
      <p className="lane-eyebrow">Proposed schedule</p>
      <h3 className="lane-h2 mt-1">{title || "Your schedule"}</h3>
      {/* TEMP-TEST (instructor name in slots) */}
      {visibleInstructorName(lessons[0]?.instructorName) && (
        <p className="mt-1 text-[13px] font-bold text-lane-ink">
          Instructor: {lessons[0].instructorName}
        </p>
      )}
      <p className="lane-meta mt-2" data-testid="plan-sub">
        {lessons.length} {lessons.length === 1 ? "lesson" : "lessons"}
        {slotDurationMinutes ? `, ${slotDurationMinutes % 60 === 0 ? `${slotDurationMinutes / 60} ${slotDurationMinutes === 60 ? "hour" : "hours"}` : `${slotDurationMinutes} minutes`} each` : ""}, same instructor.
        {editable ? " One lesson per day, with at most one day off between lessons. Tap Change to see available alternatives." : ""}
      </p>
      {notice ? (
        <p role="status" className="lane-note-warn mb-4 mt-3">{notice}</p>
      ) : null}
      <ul className="mt-4 space-y-2">
        {lessons.map((l) => {
          const isEditing = editingLesson === l.lesson;
          return (
            <li key={`${l.date}|${l.start_time}`} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-lane-hairline bg-white px-3 py-2.5">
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
                  {l.breached ? (
                    <span className="rounded-full border border-[#F2C14E] bg-[#FFF8E6] px-2 py-0.5 text-[10px] font-semibold text-[#6B5320]">
                      Outside your preferred times
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-2.5">
                  <span className="text-[13px] font-bold tabular-nums text-lane-ink">
                    {formatClock12(l.start_time)} – {formatClock12(l.end_time)}
                  </span>
                  {editable ? (
                    <button
                      type="button"
                      onClick={() => (isEditing ? onCancelEdit() : onChangeLesson(l.lesson))}
                      disabled={
                        candidateLoading ||
                        loading ||
                        (disableEditLesson != null && l.lesson === disableEditLesson)
                      }
                      className="inline-flex items-center gap-1 rounded-full border-[1.5px] border-lane-ink bg-white px-3 py-1 text-[11px] font-bold text-lane-ink transition hover:bg-lane-lime/40 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isEditing ? (
                        <>
                          <X className="h-3 w-3" aria-hidden="true" /> Cancel
                        </>
                      ) : (
                        "Change"
                      )}
                    </button>
                  ) : null}
                </span>
              </div>

              {isEditing && (
                <div className="rounded-[14px] border-[1.5px] border-lane-ink bg-lane-palelime px-3 py-3">
                  {candidateLoading ? (
                    <div className="flex items-center gap-2 text-[13px] text-lane-grey">
                      <Loader2 className="h-4 w-4 animate-spin text-lane-green" aria-hidden="true" /> Finding other free times for this
                      lesson…
                    </div>
                  ) : candidateError ? (
                    <BookingErrorNotice error={candidateError} />
                  ) : candidateDates.length === 0 ? (
                    <p className="text-[13px] text-lane-slate">
                      There are no other free times for this lesson right now. Please try again
                      shortly.
                    </p>
                  ) : (
                    <CandidateDates key={editingLesson} dates={candidateDates} lessonNo={editingLesson} onPick={onPickCandidate} onCancel={onCancelEdit} />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="lane-meta mt-4" data-testid="plan-final-note">We'll confirm the final schedule with you after booking.</p>
      {children}
    </section>
  );
}