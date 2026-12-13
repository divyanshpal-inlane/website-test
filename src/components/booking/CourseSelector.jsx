import { Clock, CreditCard, Home, Lock, ShieldCheck } from "lucide-react";
import { formatINR } from "../../services/bookingApi";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import { orderModules } from "../../utils/courseDisplay";

/**
 * Phase 2: when `pricingLocked` is true (gated variant, no lead captured yet)
 * the price line becomes a "View price" CTA, and selecting a card opens the
 * lead-capture sheet via `onViewPrice` instead of choosing the plan. Course
 * information (name, description, lessons, duration) is always shown.
 *
 * With `pricingLocked` false the component behaves exactly as before.
 *
 * UI-only (Figma "Courses for you"): the recommended / longest course is shown as one large featured card, every other
 * course as a compact "skill module" card, followed by the trust strip. Which course is chosen, the tracking event and
 * the locked-price behaviour are exactly what they were.
 */

const lessonsOf = (c) => Number(c.totalLessons || c.duration || 0);

// Hour pills cycle through the design's accent colours.
const PILL_TONES = ["bg-lane-cyan", "bg-lane-lavender", "bg-lane-yellow", "bg-lane-magenta"];

const TRUST = [
  { icon: ShieldCheck, text: "Dual-control car, every lesson" },
  { icon: Home, text: "Pickup from your door" },
  { icon: CreditCard, text: "Govt-licensed driving school" },
];

export default function CourseSelector({ courses, courseId, onChange, pricingLocked = false, onViewPrice }) {
  const pick = (course) => {
    if (pricingLocked) {
      if (onViewPrice) onViewPrice(course);
      return;
    }
    onChange(course);
    // Funnel: `course_selected` — the plan the customer picked.
    void trackFunnelEvent(
      "course_selected",
      {
        course_id: String(course.id ?? ""),
        course_code: course.code == null ? null : String(course.code),
        course_price: Number(course.price) || 0,
      },
      { target: String(course.id ?? "") },
    );
  };

  // One featured course (the recommended one, else the longest), the rest are modules.
  const featured =
    courses.length > 1
      ? courses.find((c) => c.isRecommended) ||
        courses.reduce((best, c) => (lessonsOf(c) > lessonsOf(best) ? c : best), courses[0])
      : courses[0] || null;
  // The Demo Lesson right below the featured course, then the modules from the shortest to the longest.
  const modules = featured ? orderModules(courses.filter((c) => c !== featured)) : [];

  const priceBlock = (course, big) =>
    pricingLocked ? (
      <span
        data-testid="view-price"
        className="inline-flex items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-green px-5 py-2.5 text-[14px] font-bold text-white shadow-sticker-sm"
      >
        <Lock className="h-4 w-4" aria-hidden="true" />
        View price
      </span>
    ) : (
      <span className={`block font-extrabold leading-[1.1] tabular-nums text-lane-ink ${big ? "text-[28px]" : "text-[18px] sm:text-[22px]"}`}>
        {course.price > 0 ? formatINR(course.price) : "Price on request"}
      </span>
    );

  const chosenTag = (active) =>
    active ? (
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-lane-green text-[13px] font-bold text-white" aria-hidden="true">
        ✓
      </span>
    ) : null;

  const selectPill = (active) =>
    pricingLocked ? null : (
      <span
        className={`inline-flex h-10 items-center justify-center rounded-full border-[1.5px] border-lane-ink px-5 text-[14px] max-sm:h-8 max-sm:px-3.5 max-sm:text-[12px] font-bold shadow-sticker-sm ${
          active ? "bg-lane-ink text-white" : "bg-lane-green text-white"
        }`}
      >
        {active ? "Selected" : "Select"}
      </span>
    );

  return (
    <section className="space-y-8" aria-labelledby="course-heading">
      <h2 id="course-heading" className="sr-only">
        Available plans
      </h2>

      {pricingLocked && courses.length > 0 && (
        <p className="lane-meta">Enter your details once to see the price of every plan.</p>
      )}

      {courses.length === 0 ? (
        <p className="lane-note">No courses are available right now. Please check back later.</p>
      ) : (
        <>
          {/* Featured course */}
          {featured &&
            (() => {
              const active = courseId === featured.id;
              return (
                <button
                  type="button"
                  data-testid="course-card"
                  data-course-id={featured.id}
                  aria-pressed={active}
                  onClick={() => pick(featured)}
                  className={`block w-full rounded-[22px] border-[1.5px] border-lane-ink p-5 text-left shadow-sticker-lg transition hover:-translate-y-0.5 sm:p-7 ${
                    active ? "bg-lane-palelime" : "bg-white"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="inline-flex items-center rounded-full border-[1.2px] border-lane-ink bg-lane-lime px-3 py-1 text-[12px] font-semibold uppercase tracking-wide" data-testid="course-most-popular">
                        Most popular
                      </span>
                      <h3 className="mt-3 break-words text-[22px] font-extrabold leading-[1.15] tracking-[-0.33px] text-lane-ink [overflow-wrap:anywhere] sm:text-[32px]">
                        {String(featured.name).split("/").join("/​")}
                      </h3>
                    </div>
                    {chosenTag(active)}
                  </div>

                  <div className="mt-3 flex flex-wrap gap-2">
                    {featured.duration ? (
                      <span className="lane-chip">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {featured.duration} hours
                      </span>
                    ) : null}
                    {featured.totalLessons ? <span className="lane-chip">{featured.totalLessons} lessons</span> : null}
                  </div>

                  {featured.description ? (
                    <p className="lane-body mt-4 max-w-2xl">{featured.description}</p>
                  ) : null}

                  <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
                    {priceBlock(featured, true)}
                    {selectPill(active)}
                  </div>
                </button>
              );
            })()}

          {/* Short skill modules */}
          {modules.length > 0 && (
            <div>
              <h2 className="lane-h2">Short skill modules</h2>
              <p className="lane-body mt-1">Already driving? Fix just the one thing that scares you.</p>
              <div className="mt-4 grid grid-cols-2 gap-2.5 sm:gap-4">
                {modules.map((course, i) => {
                  const active = courseId === course.id;
                  return (
                    <button
                      key={course.id}
                      type="button"
                      data-testid="course-card"
                      data-course-id={course.id}
                      aria-pressed={active}
                      onClick={() => pick(course)}
                      className={`flex min-w-0 flex-col rounded-[16px] border-[1.5px] border-lane-ink p-3 text-left sm:rounded-[18px] sm:p-[18px] shadow-sticker transition hover:-translate-y-0.5 ${
                        active ? "bg-lane-palelime" : "bg-white"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="min-w-0 text-[14px] font-extrabold leading-[1.25] text-lane-ink sm:text-[17px]">{course.name}</h3>
                        {chosenTag(active)}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        {course.duration ? (
                          <span
                            className={`inline-flex items-center rounded-full border-[1.2px] border-lane-ink px-2.5 py-0.5 text-[12px] font-semibold ${PILL_TONES[i % PILL_TONES.length]}`}
                          >
                            {course.duration} hrs
                          </span>
                        ) : null}
                        {course.totalLessons ? (
                          <span className="text-[12px] text-lane-grey">{course.totalLessons} {Number(course.totalLessons) === 1 ? "lesson" : "lessons"}</span>
                        ) : null}
                      </div>
                      {course.description ? <p className="lane-meta mt-2 line-clamp-3 max-sm:text-[12px] max-sm:leading-[1.35]">{course.description}</p> : null}
                      <div className="mt-auto flex flex-wrap items-end justify-between gap-x-2 gap-y-2 pt-3 sm:pt-4">
                        {priceBlock(course, false)}
                        {selectPill(active)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Trust strip */}
          <ul className="flex flex-wrap items-center justify-center gap-x-8 gap-y-3 rounded-[14px] border border-lane-hairline bg-white px-5 py-4">
            {TRUST.map(({ icon: Icon, text }) => (
              <li key={text} className="inline-flex items-center gap-2 text-[13px] font-semibold text-lane-ink">
                <Icon className="h-[18px] w-[18px] text-lane-green" aria-hidden="true" />
                {text}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
