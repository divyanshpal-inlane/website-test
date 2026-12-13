import { CalendarDays, CheckCircle2 } from "lucide-react";
import { formatINR } from "../../services/bookingApi";
import { paymentAmounts } from "../../utils/reviewPricing";

const fmtSlot = (s) =>
  `${new Date(`${s.date}T00:00:00`).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  })}, ${s.start} – ${s.end}`;

// UI-only restyle: same props and totals.
export default function BookingSummary({ config, form, heldSlots }) {
  const course = (config?.courses || []).find((c) => c.id === form.courseId);
  const addons = (config?.addons || []).filter((a) => (form.addonIds || []).includes(a.id));
  const included = (config?.courseAddons || [])
    .filter((ca) => ca.courseId === form.courseId && ca.included)
    .map((ca) => (config?.addons || []).find((a) => a.id === ca.addonId))
    .filter(Boolean);

  const base = course?.price || 0;
  const addonsTotal = addons.reduce((sum, a) => sum + Number(a.price || 0), 0);
  const total = base + addonsTotal;
  const split = paymentAmounts(total, "first_half");

  // Schedule source of truth: held (reserved) lessons first, then the plan
  // preview from the schedule step, then the legacy client-side selection.
  const planned = (heldSlots && heldSlots.length > 0
    ? heldSlots
    : form.planPreview?.lessons || form.selectedSlots || []
  ).map((s) => ({
    lesson: s.lesson,
    date: s.date,
    start: s.start || s.start_time,
    end: s.end || s.end_time,
  }));
  const slots = planned
    .filter((s) => s.date && s.start)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));

  return (
    <div className="lane-card">
      <p className="lane-eyebrow">Your plan</p>
      <h3 className="lane-h2 mt-1 mb-4">Your plan</h3>

      <div className="space-y-4 text-[14px]">
        {course ? (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-bold text-lane-ink">{course.name}</p>
              <p className="lane-meta">
                {course.duration} hours · {course.totalLessons || course.duration || "—"} lessons
              </p>
            </div>
            <p className="shrink-0 font-bold tabular-nums text-lane-ink">{formatINR(course.price)}</p>
          </div>
        ) : (
          <p className="font-bold text-lane-ink">—</p>
        )}

        {addons.length > 0 && (
          <div>
            {addons.map((a) => (
              <div key={a.id} className="flex items-start justify-between gap-3">
                <p className="text-lane-slate">{a.name}</p>
                <p className="font-semibold tabular-nums text-lane-ink">{formatINR(a.price)}</p>
              </div>
            ))}
          </div>
        )}

        {included.length > 0 && (
          <div className="rounded-[14px] border border-lane-hairline bg-lane-palelime p-3">
            <p className="lane-eyebrow mb-1">Included with your course</p>
            {included.map((a) => (
              <p key={a.id} className="flex items-center gap-1.5 text-lane-slate">
                <CheckCircle2 className="h-3.5 w-3.5 text-lane-ink" aria-hidden="true" />
                {a.name}
              </p>
            ))}
          </div>
        )}

        <div className="h-px bg-lane-hairline" />

        {slots.length > 0 ? (
          <div>
            <p className="mb-1.5 flex items-center gap-1.5 font-bold text-lane-ink">
              <CalendarDays className="h-4 w-4" aria-hidden="true" />
              Your lessons ({slots.length})
            </p>
            <ul className="space-y-1 text-lane-slate">
              {slots.map((s) => (
                <li key={`${s.date}|${s.start}`}>
                  {typeof s.lesson === "number" ? `Lesson ${s.lesson} · ` : ""}
                  {fmtSlot(s)}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="rounded-[14px] bg-lane-inset p-3 text-lane-slate">
            Scheduling: we'll assign your instructor and book your lessons after payment.
          </p>
        )}

        {form.femalePreference && (
          <p className="text-lane-slate">
            Preferred instructor: <span className="font-semibold text-lane-ink">female instructor</span>
          </p>
        )}

        <div className="h-px bg-lane-hairline" />

        {form.installmentMode === "first_half" ? (
          <div className="space-y-1">
            <div className="flex justify-between">
              <span className="text-lane-slate">First installment (today)</span>
              <span className="font-semibold tabular-nums text-lane-ink">{formatINR(split?.payNow)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-lane-slate">Second installment (later)</span>
              <span className="font-semibold tabular-nums text-lane-ink">{formatINR(split?.dueLater)}</span>
            </div>
            <div className="flex justify-between border-t-[1.5px] border-lane-ink pt-2">
              <span className="font-bold text-lane-ink">Plan total</span>
              <span className="font-extrabold tabular-nums text-lane-ink">{formatINR(total)}</span>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <span className="text-[15px] font-bold text-lane-ink">Total</span>
            <span className="text-[22px] font-extrabold tabular-nums text-lane-ink">{formatINR(total)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
