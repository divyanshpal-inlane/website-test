import { useEffect, useState } from "react";
import { useLocation, useNavigate, Link } from "react-router-dom";
import { Check, CalendarDays, ClipboardList, Clock, FileUp, MapPin, MessageCircle } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { formatINR } from "../../services/bookingApi";
import { LANE_APP_URL, WHATSAPP_URL, visibleInstructorName } from "../../config/journey";
import { LANE_DOCUMENT_UPLOAD_URL } from "../../config/journey";
import { formatLongDate } from "../../utils/formatDate";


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
  // Which of the confirmations this is: each has its own headline ("You're booked" is only true when the lessons are confirmed).
  const variant = rtoOnly ? "rto" : ownLL ? "own" : licenceFirst ? "licence" : state.confirmed === false ? "locking" : "booked";
  const COPY = {
    booked: { badge: "Booking confirmed", title: "You're booked. Seatbelt on!", sub: "Confirmation sent on WhatsApp, SMS and email." },
    locking: { badge: "Payment received", title: "Payment done. Locking your lessons.", sub: "This usually takes a few minutes. We'll confirm on WhatsApp and SMS as soon as it's done." },
    licence: { badge: "Payment received", title: "You're in! Licence first.", sub: "We'll apply for your learner's licence now. Once it's ready, we'll plan your lessons with you." },
    own: { badge: "Payment received", title: "You're in! Over to your LL.", sub: "Once your learner's licence is ready, upload it and we'll plan your lessons." },
    rto: { badge: "Payment received", title: "You're in! Licence help is on.", sub: "Your payment was received. We'll start your licence paperwork." },
  }[variant];
  const instructorName = firstLesson ? visibleInstructorName(firstLesson.instructor) : "";

  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="lane-shell min-h-[70vh] pb-10">
      {/* Win moment */}
      <section className="bg-lane-green px-4 py-12 text-center sm:py-16">
        <span className="inline-flex -rotate-2 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 py-1.5 text-[14px] font-bold text-lane-ink shadow-sticker-sm" data-testid="success-badge">
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" /> {COPY.badge}
        </span>
        <h1 className="lane-h1 mt-5 lg:text-[56px]" data-testid="success-title" data-variant={variant}>{COPY.title}</h1>
        <p className="mx-auto mt-3 max-w-xl text-[15px] leading-[1.4] text-lane-ink sm:text-[16px]">{COPY.sub}</p>
        {variant === "locking" ? (
          <p className="mx-auto mt-2 max-w-xl text-[14px] font-semibold leading-[1.4] text-lane-ink" data-testid="success-reassurance">
            If we can't confirm these exact times, we'll call you to find new ones. Your payment is safe.
          </p>
        ) : null}
      </section>

      <div className="mx-auto w-full max-w-[1000px] px-4 pt-8 sm:px-6 sm:pt-10">
        {/* Your first lesson */}
        {showFirstClass && (
          <section className="lane-card mb-4 text-left sm:p-[26px]" data-testid="success-first-class">
            <p className="lane-eyebrow">Your first lesson{variant === "locking" ? " · Being confirmed" : ""}</p>
            <div className="mt-4 flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
              <ul className="min-w-0 space-y-2 pt-0.5 text-[14px] leading-[1.35] text-lane-ink sm:text-[15px]">
                <li className="flex items-center gap-2">
                  <Clock className="h-4 w-4 shrink-0 text-lane-green" aria-hidden="true" />
                  <span data-testid="success-first-when">
                    {formatLongDate(firstLesson.date)} · {formatTime(firstLesson.start)}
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

              {instructorName ? (
                <div className="flex shrink-0 items-center gap-3">
                  <span className="grid h-12 w-12 place-items-center rounded-full border-[1.5px] border-lane-ink bg-lane-lime text-[14px] font-bold text-lane-ink" aria-hidden="true">
                    {initialsOf(instructorName)}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[16px] font-extrabold leading-[1.3] text-lane-ink">{instructorName}</span>
                    <span className="block text-[12px] text-lane-grey">Your instructor</span>
                  </span>
                </div>
              ) : (
                <p className="max-w-[16rem] text-[13px] leading-[1.35] text-lane-grey" data-testid="success-instructor-later">
                  We'll share your instructor's name a day before your first lesson.
                </p>
              )}
            </div>

            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => downloadCalendar(lessons, summary.pickup, state.bookingId)}
                className="lane-btn-secondary h-[47px] px-5 text-[14px]"
              >
                <CalendarDays className="h-[18px] w-[18px]" aria-hidden="true" /> Add to calendar
              </button>
              <a href={WHATSAPP_URL} target="_blank" rel="noopener noreferrer" className="lane-btn-secondary h-[47px] px-5 text-[14px]">
                <MessageCircle className="h-[18px] w-[18px]" aria-hidden="true" /> Chat on WhatsApp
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
                <span>{showFirstClass ? "Due after your first lesson" : "Due later"} <span className="text-[12px]">(we'll send a payment link)</span></span>
                <span className="font-bold tabular-nums text-lane-ink">{formatINR(summary.dueLater)}</span>
              </div>
            ) : null}
          </div>
        )}

        {/* The one next step for this confirmation */}
        {(variant === "booked" || variant === "locking") && (
          <section className="lane-card mb-6 text-left" data-testid="success-next-step">
            <p className="lane-eyebrow">One thing before Day 1</p>
            <p className="lane-body mt-2">Fill your onboarding form in the Lane app within a week. It's quick and helps your instructor plan your first lesson.</p>
            <a href={LANE_APP_URL} target="_blank" rel="noopener noreferrer" data-testid="onboarding-button" className="lane-btn-primary mt-4 lane-btn-block sm:w-auto">
              <ClipboardList className="h-4 w-4" aria-hidden="true" /> Open the Lane app
            </a>
          </section>
        )}
        {variant === "licence" && (
          <section className="lane-card mb-6 text-left" data-testid="success-next-step">
            <p className="lane-eyebrow">What we need from you</p>
            <p className="lane-body mt-2">Complete your learner’s licence application in the Lane app. Keep your Aadhaar, address proof and a passport-size photo ready.</p>
            <a href={LANE_DOCUMENT_UPLOAD_URL} target="_blank" rel="noopener noreferrer" data-testid="onboarding-button" className="lane-btn-primary mt-4 lane-btn-block sm:w-auto">
              <FileUp className="h-4 w-4" aria-hidden="true" /> Upload documents in the Lane app
            </a>
            <p className="lane-meta mt-2">Sign in with the same mobile number you used here.</p>
          </section>
        )}
        {variant === "own" && (
          <section className="lane-card mb-6 text-left" data-testid="success-next-step">
            <p className="lane-eyebrow">Next step</p>
            <p className="lane-body mt-2">Upload your learner's licence in the Lane app, or send it to us on WhatsApp.</p>
            <div className="mt-4 flex flex-wrap gap-3">
              <a href={LANE_APP_URL} target="_blank" rel="noopener noreferrer" data-testid="onboarding-button" className="lane-btn-primary lane-btn-block sm:w-auto">
                <FileUp className="h-4 w-4" aria-hidden="true" /> Open the Lane app
              </a>
              <a href={WHATSAPP_URL} target="_blank" rel="noopener noreferrer" className="lane-btn-secondary lane-btn-block sm:w-auto">
                <MessageCircle className="h-4 w-4" aria-hidden="true" /> Send on WhatsApp
              </a>
            </div>
          </section>
        )}
        {variant === "rto" && (
          <section className="lane-card mb-6 text-left" data-testid="success-next-step">
            <p className="lane-eyebrow">What we need from you</p>
            <p className="lane-body mt-2">Upload your documents in the Lane app so we can start your application. Sign in with the same mobile number you used here.</p>
            <a href={LANE_DOCUMENT_UPLOAD_URL} target="_blank" rel="noopener noreferrer" data-testid="onboarding-button" className="lane-btn-primary mt-4 lane-btn-block sm:w-auto">
              <FileUp className="h-4 w-4" aria-hidden="true" /> Upload documents in the Lane app
            </a>
          </section>
        )}

        {/* The booking reference, for the confirmations that have no first lesson to show */}
        {!showFirstClass && state.bookingId ? (
          <div className="lane-card mb-6 text-left" data-testid="success-details">
            <p className="text-[12px] font-semibold text-lane-grey">Booking ID</p>
            <p className="break-all text-[14px] font-bold text-lane-ink" data-testid="success-ref">{state.bookingId}</p>
          </div>
        ) : null}

        {(variant === "booked" || variant === "locking" || variant === "own") && (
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

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button type="button" onClick={() => navigate("/")} className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto">
            {rtoOnly ? "Go to homepage" : "Browse more courses"}
          </button>
          <Link to="/blog/reschedule-policy" className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto">
            View reschedule policy
          </Link>
        </div>
      </div>
    </div>
  );
}
