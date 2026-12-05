import { useEffect, useState } from "react";
import { useLocation, useNavigate, Link } from "react-router-dom";
import { Check, CalendarDays, ClipboardList, Clock, FileUp, MapPin, MessageCircle } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { formatINR } from "../../services/bookingApi";
import { selectionRows } from "../../utils/selectionRows";
import { LANE_APP_URL, visibleInstructorName } from "../../config/journey";

const APP_SIGNUP_URL = "https://inlane.in/signup";
// The support WhatsApp number used across the site (see the thank-you page).
const WHATSAPP_URL = "https://wa.me/916366212914";

// ---- display helpers for "Your first class" (all client-side, nothing is sent anywhere) ----
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function dateTile(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return { weekday: WEEKDAYS[d.getUTCDay()], day: d.getUTCDate(), month: MONTHS[d.getUTCMonth()] };
}

const minutesOf = (t) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(t || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

function formatTime(t) {
  const mins = minutesOf(t);
  if (mins == null) return t || "";
  const h24 = Math.floor(mins / 60);
  return `${h24 % 12 || 12}:${String(mins % 60).padStart(2, "0")} ${h24 >= 12 ? "PM" : "AM"}`;
}

function formatDuration(start, end) {
  const a = minutesOf(start);
  const b = minutesOf(end);
  if (a == null || b == null || b <= a) return "";
  const mins = b - a;
  if (mins % 60 === 0) return `${mins / 60} hour${mins === 60 ? "" : "s"}`;
  return `${mins} min`;
}

const initialsOf = (name) =>
  String(name || "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("");

const icsEscape = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Downloads one .ics file holding every lesson (times are India time). */
function downloadCalendar(lessons, pickup, bookingId) {
  const local = (date, time) => {
    const mins = minutesOf(time) ?? 0;
    return `${String(date).replace(/-/g, "")}T${String(Math.floor(mins / 60)).padStart(2, "0")}${String(mins % 60).padStart(2, "0")}00`;
  };
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const events = lessons.flatMap((l, i) => [
    "BEGIN:VEVENT",
    `UID:lane-${bookingId || "booking"}-${i + 1}@inlane.in`,
    `DTSTAMP:${stamp}`,
    `DTSTART;TZID=Asia/Kolkata:${local(l.date, l.start)}`,
    `DTEND;TZID=Asia/Kolkata:${local(l.date, l.end || l.start)}`,
    `SUMMARY:${icsEscape(`Lane driving lesson ${l.lesson || i + 1}`)}`,
    ...(pickup ? [`LOCATION:${icsEscape(pickup)}`] : []),
    "END:VEVENT",
  ]);
  const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lane//Booking//EN", "CALSCALE:GREGORIAN", ...events, "END:VCALENDAR"].join("\r\n");
  const url = URL.createObjectURL(new Blob([body], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "lane-driving-lessons.ics";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The three checks every instructor passes (brand copy from the design).
const CHECKS = [
  { n: "01", tone: "bg-lane-cyan", title: "Can they teach?", body: "We watch how they handle someone who's frozen at a junction." },
  { n: "02", tone: "bg-lane-yellow", title: "Can they drive?", body: "Someone from Lane sits in the car with them before anyone else does." },
  { n: "03", tone: "bg-lane-lavender", title: "Are they who they say?", body: "Licence and car papers checked against official records." },
];

// UI-only restyle (Figma "Booking confirmed"): same state, reset and navigation.
export default function BookingSuccess() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = location.state || {};
  const { reset, form } = useBooking();
  // Read once, on the first render, before reset() below clears the booking: only used to greet the customer by name.
  const [firstName] = useState(() => String(form?.customer?.name || "").trim().split(/\s+/)[0] || "");
  // What the customer chose, also read once before reset(): shown under "Your booking" (only what they actually chose).
  const [rows] = useState(() => selectionRows(form));
  const rtoOnly = state.rtoOnly === true;
  // No licence yet: the request goes to the LL -> DL pipeline, the learner's licence is made first, classes follow.
  const licenceFirst = state.licenceFirst === true;
  // "Bring my own LL": paid for the course; our team contacts them to schedule once their LL is ready.
  const ownLL = state.ownLL === true;
  // What was booked and paid (passed by the review page; display only).
  const summary = state.summary || null;
  const lessons = Array.isArray(summary?.lessons) ? summary.lessons : [];
  const firstLesson = lessons[0] || null;
  const tile = firstLesson ? dateTile(firstLesson.date) : null;
  const showFirstClass = Boolean(firstLesson && tile) && !rtoOnly && !licenceFirst;

  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="lane-shell min-h-[70vh] pb-10">
      {/* Win moment */}
      <section className="bg-lane-green px-4 py-12 text-center sm:py-16">
        <span className="inline-flex -rotate-2 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 py-1.5 text-[14px] font-bold text-lane-ink shadow-sticker-sm">
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" /> Booking confirmed
        </span>
        <h1 className="lane-h1 mt-5 lg:text-[56px]">You're booked{firstName ? `, ${firstName}` : ""}!</h1>
        <p className="mx-auto mt-3 max-w-xl text-[15px] leading-[1.4] text-lane-ink sm:text-[16px]">
          {rtoOnly
            ? "Your payment was successful — our team will start your RTO paperwork."
            : ownLL
              ? "Your payment was received. Our team will contact you shortly to schedule your classes once your Learner's Licence is ready."
              : licenceFirst
              ? "Your payment was received. Our licence team will first get your learner's licence made, and then we will schedule your classes with you."
              : state.confirmed === false
                ? "Your payment was received. We're confirming your lesson slots now."
                : "Confirmation sent on WhatsApp, SMS and email."}
        </p>
      </section>

      <div className="mx-auto w-full max-w-[1000px] px-4 pt-8 sm:px-6 sm:pt-10">
        {/* Your first class (Figma "09 Booking confirmed") */}
        {showFirstClass && (
          <section className="lane-card mb-4 text-left sm:p-[26px]" data-testid="success-first-class">
            <p className="lane-eyebrow">Your first class</p>
            <div className="mt-4 flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-5">
                <div
                  className="grid h-[99px] w-[63px] shrink-0 place-content-center rounded-[14px] border-[1.5px] border-lane-ink bg-lane-lime text-center text-lane-ink"
                  aria-hidden="true"
                >
                  <span className="text-[12px] font-bold leading-[1.3]">{tile.weekday}</span>
                  <span className="text-[30px] font-extrabold leading-[1.1]">{tile.day}</span>
                  <span className="text-[12px] font-bold leading-[1.3]">{tile.month}</span>
                </div>
                <ul className="min-w-0 space-y-2 pt-0.5 text-[14px] leading-[1.35] text-lane-ink sm:text-[15px]">
                  <li className="flex items-center gap-2">
                    <Clock className="h-4 w-4 shrink-0 text-lane-green" aria-hidden="true" />
                    <span>
                      {formatTime(firstLesson.start)}
                      {formatDuration(firstLesson.start, firstLesson.end) ? ` · ${formatDuration(firstLesson.start, firstLesson.end)}` : ""}
                    </span>
                  </li>
                  {summary.pickup ? (
                    <li className="flex items-start gap-2">
                      <MapPin className="mt-[3px] h-4 w-4 shrink-0 text-lane-green" aria-hidden="true" />
                      <span className="break-words">Pickup at {summary.pickup}</span>
                    </li>
                  ) : null}
                </ul>
              </div>

              {visibleInstructorName(firstLesson.instructor) ? (
                <div className="flex shrink-0 items-center gap-3">
                  <span className="grid h-12 w-12 place-items-center rounded-full border-[1.5px] border-lane-ink bg-lane-lime text-[14px] font-bold text-lane-ink" aria-hidden="true">
                    {initialsOf(visibleInstructorName(firstLesson.instructor))}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[16px] font-extrabold leading-[1.3] text-lane-ink">{visibleInstructorName(firstLesson.instructor)}</span>
                    <span className="block text-[12px] text-lane-grey">Your instructor</span>
                  </span>
                </div>
              ) : null}
            </div>

            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => downloadCalendar(lessons, summary.pickup, state.bookingId)}
                className="lane-btn-secondary h-[47px] px-5 text-[14px]"
              >
                <CalendarDays className="h-[18px] w-[18px]" aria-hidden="true" /> Add to calendar
              </button>
              <a
                href={WHATSAPP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="lane-btn-secondary h-[47px] px-5 text-[14px]"
              >
                <MessageCircle className="h-[18px] w-[18px]" aria-hidden="true" /> WhatsApp us
              </a>
            </div>
          </section>
        )}

        {/* What was paid, and what is still due */}
        {summary && summary.paidToday > 0 && (
          <div className="mb-6 rounded-[14px] border border-lane-ink bg-white p-[18px] text-[14px] leading-[1.35] text-lane-grey" data-testid="success-paid">
            <div className="flex items-center justify-between gap-4">
              <span>Paid today</span>
              <span className="font-bold tabular-nums text-lane-ink">{formatINR(summary.paidToday)}</span>
            </div>
            {summary.dueLater > 0 ? (
              <div className="mt-2 flex items-center justify-between gap-4">
                <span>{showFirstClass ? "Due after your first class" : "Due later"}</span>
                <span className="font-bold tabular-nums text-lane-ink">{formatINR(summary.dueLater)}</span>
              </div>
            ) : null}
          </div>
        )}

        {/* The onboarding form lives in the Lane app: the customer fills it within a week for smooth classes. */}
        <a
          href={LANE_APP_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="onboarding-button"
          className="lane-btn-secondary mb-6 flex h-auto w-full items-center justify-start gap-3 py-3 text-left"
        >
          <ClipboardList className="h-5 w-5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            <span className="block text-[14px] font-extrabold leading-[1.3] text-lane-ink">Onboarding form in the Lane app</span>
            <span className="block text-[12px] font-normal leading-[1.35] text-lane-grey">Fill it within 1 week for smooth classes.</span>
          </span>
        </a>

        {/* The reference design is just the first class, the payment and the three checks. The guidance below is only for a
            booking with no first class to show (RTO only, licence first, or no lesson details). */}
        {!showFirstClass && (
          <>
            {(state.bookingId || rows.length > 0) && (
              <div className="lane-card mb-6 text-left" data-testid="success-details">
                <p className="lane-eyebrow mb-4">Your booking</p>
                <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
                  {state.bookingId ? (
                    <div className="min-w-0">
                      <dt className="text-[12px] font-semibold text-lane-grey">Booking reference</dt>
                      <dd className="break-all text-[14px] font-bold text-lane-ink" data-testid="success-ref">{state.bookingId}</dd>
                    </div>
                  ) : null}
                  {rows.map((r) => (
                    <div key={r.key} className="min-w-0">
                      <dt className="text-[12px] font-semibold text-lane-grey">{r.label}</dt>
                      <dd className="break-words text-[14px] font-bold text-lane-ink">{r.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}

            <div className="lane-card text-left">
              <p className="lane-eyebrow mb-4">What happens next</p>
              <ul className="space-y-4 text-[14px] leading-[1.35] text-lane-slate">
                <li className="flex gap-3">
                  <span className="lane-roundel lane-roundel-lime h-9 w-9">
                    <CalendarDays className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <span>
                    {rtoOnly
                      ? "Upload your documents on the app so our team can start your RTO application."
                      : ownLL
                        ? "Our team will call you to confirm when your Learner's Licence will be ready, and to schedule your classes."
                        : licenceFirst
                        ? "Upload your documents on the app so our licence team can start your learner's licence application. Your classes are scheduled once it is ready."
                        : "Our team will reach out on WhatsApp to confirm your pickup address and trainer."}
                  </span>
                </li>
                {!rtoOnly && !licenceFirst && (
                  <li className="flex gap-3">
                    <span className="lane-roundel lane-roundel-cyan h-9 w-9">
                      <MessageCircle className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <span>Keep an eye out for reminders — a lesson a day keeps the potholes away.</span>
                  </li>
                )}
              </ul>
            </div>

            <div className="lane-card mt-4 text-left">
              <div className="flex items-start gap-3">
                <span className="lane-roundel lane-roundel-green h-9 w-9">
                  <FileUp className="h-4 w-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-[15px] font-bold text-lane-ink">
                    {rtoOnly ? "Upload your documents in the Lane app" : "Have your licence ready to upload in the Lane app"}
                  </p>
                  <p className="lane-meta mt-1">
                    {rtoOnly
                      ? "Sign in with the same phone number to upload the documents needed for your RTO application."
                      : "Sign in with the same phone number to upload your licence so we can verify it before your lessons go live."}
                  </p>
                  <button
                    type="button"
                    onClick={() => window.open(APP_SIGNUP_URL, "_blank")}
                    className="lane-btn-secondary mt-4 lane-btn-block sm:w-auto"
                  >
                    Open the Lane app
                  </button>
                </div>
              </div>
            </div>

          </>
        )}

        {!rtoOnly && !licenceFirst && (
          <section className="mt-10" data-testid="success-checks">
            <h2 className="lane-h2">Who's beside you</h2>
            <p className="lane-body mt-1">Nobody teaches at Lane until they've passed all three checks.</p>
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
              {CHECKS.map((c) => (
                <div key={c.n} className={`rounded-[18px] border-[1.5px] border-lane-ink p-5 shadow-sticker ${c.tone}`}>
                  <p className="text-[11px] font-bold uppercase tracking-[0.33px] text-lane-ink">Check {c.n}</p>
                  <h3 className="mt-2 text-[19px] font-extrabold leading-[1.2] text-lane-ink">{c.title}</h3>
                  <p className="mt-2 text-[13px] leading-[1.35] text-lane-ink">{c.body}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        {!showFirstClass && (
          <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <button
              type="button"
              onClick={() => navigate("/")}
              className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto"
            >
              {rtoOnly ? "Go to homepage" : "Browse more courses"}
            </button>
            <Link
              to="/blog/reschedule-policy"
              className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto"
            >
              View reschedule policy
            </Link>
          </div>
        )}

      </div>
    </div>
  );
}
