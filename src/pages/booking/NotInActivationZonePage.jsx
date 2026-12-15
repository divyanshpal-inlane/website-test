import { useEffect, useMemo, useState } from "react";
import { Helmet } from "react-helmet-async";
import { Link, useNavigate } from "react-router-dom";
import { CheckCircle2, Loader2, MapPinOff } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { BookingApiError, captureFunnelEntry, formatINR } from "../../services/bookingApi";
import FunnelEntryGate from "../../components/booking/FunnelEntryGate";
import { displayLocation } from "../../utils/locationLabel";
import { cityAndArea } from "../../utils/placeParts";
import { cleanPhone, validateEntry } from "../../utils/entryValidation";
import { getFunnelSessionId, trackFunnelEvent } from "../../utils/funnelTracking";

/**
 * Where a visitor lands when their location is not in our activation zone. Nothing can be booked here: we say so, offer to tell
 * them the day we start in their area ("Notify me": a name and a mobile number, which becomes a lead tagged "Waitlist · <city>"
 * for Sales), and show a two-line summary of what they will get when we arrive.
 */
export default function NotInActivationZonePage() {
  const navigate = useNavigate();
  const { form, setForm, setCustomer } = useBooking();
  const { config } = useBookingConfig();
  const courses = config?.courses || [];
  const place = displayLocation(form);
  const { area, city } = useMemo(() => cityAndArea(place), [place]);
  const named = [area, city].filter(Boolean).join(", ");

  const [values, setValues] = useState({ name: form.customer?.name || "", phone: form.customer?.phone || "" });
  const [errors, setErrors] = useState({});
  const [state, setState] = useState("idle"); // idle | sending | done
  const [submitError, setSubmitError] = useState("");
  const [showVerification, setShowVerification] = useState(false);

  // Nobody gets here without a location that was checked.
  useEffect(() => {
    if (!place) navigate("/book", { replace: true });
  }, [place, navigate]);
  if (!place) return null;

  // "Courses from 399. Beginner course: 10 lessons, 10,000." from the live course list (never typed in).
  const priced = courses.filter((c) => Number(c.price) > 0);
  const cheapest = priced.length ? Math.min(...priced.map((c) => Number(c.price))) : null;
  const beginner = priced.length ? [...priced].sort((a, b) => Number(b.totalLessons || 0) - Number(a.totalLessons || 0))[0] : null;
  const price = (n) => formatINR(n);

  const notify = async (e) => {
    e.preventDefault();
    if (state === "sending") return;
    const found = validateEntry(values);
    setErrors(found);
    setSubmitError("");
    if (Object.values(found).some(Boolean)) return;
    setState("sending");
    try {
      const name = values.name.trim().replace(/\s+/g, " ");
      const phone = cleanPhone(values.phone);
      if (config?.rules?.contactOtpEnabled && (form.contactVerifiedSession !== getFunnelSessionId() || cleanPhone(form.customer?.phone ?? "") !== phone)) {
        setShowVerification(true);
        setState("idle");
        return;
      }
      // No sign-up yet when they came straight from the home page: this is their sign-up (one lead per number).
      if (form.entrySession !== getFunnelSessionId()) {
        await captureFunnelEntry({ name, phone }, { rotateOnConflict: true });
        setCustomer({ name, phone });
        setForm({ entrySession: getFunnelSessionId() });
      }
      void trackFunnelEvent("waitlist_joined", { city: city || null, area: area || null }, { target: `${city || place}` });
      setState("done");
    } catch (err) {
      setSubmitError(err instanceof BookingApiError && err.message ? err.message : "We couldn't save your details. Please try again.");
      setState("idle");
    }
  };

  const field = "lane-input mt-1";
  return (
    <div className="lane-shell min-h-[70vh] pb-8" data-testid="not-in-zone">
      {showVerification && <FunnelEntryGate open verifyContacts initialValues={values}
        onClose={() => setShowVerification(false)}
        onCaptured={(customer) => {
          setCustomer(customer);
          setForm({ entrySession: getFunnelSessionId(), contactVerifiedSession: getFunnelSessionId() });
          void trackFunnelEvent("waitlist_joined", { city: city || null, area: area || null }, { target: `${city || place}` });
          setShowVerification(false);
          setState("done");
        }} />}
      <Helmet>
        <title>Lane is coming to your city</title>
        <meta name="description" content="Lane driving lessons are coming to your area. Get notified the day we launch." />
        <meta name="robots" content="noindex, follow" />
      </Helmet>
      <div className="mx-auto w-full max-w-[720px] px-4 py-10 sm:px-6 sm:py-14">
        <div className="text-center">
          <div className="mx-auto mb-5 grid h-[72px] w-[72px] place-items-center rounded-full border-[1.5px] border-lane-ink bg-lane-yellow text-lane-ink shadow-sticker">
            <MapPinOff className="h-8 w-8" aria-hidden="true" />
          </div>
          <p className="lane-eyebrow">Not in your area yet</p>
          <h1 className="lane-h1 mx-auto mt-2 max-w-2xl">We haven't reached your lane yet</h1>
          <p className="lane-body mx-auto mt-3 max-w-xl" data-testid="not-in-zone-sub">
            Lane isn't teaching in {named || "your area"} just yet. Leave your number and you'll be the first to know when we do.
          </p>
          <p className="lane-meta mx-auto mt-2 break-words text-[12px]" data-testid="not-in-zone-address">{place}</p>
        </div>

        <section className="lane-card mt-8" data-testid="notify">
          {state === "done" ? (
            <p className="flex items-start gap-2 text-[15px] font-bold text-lane-ink" role="status" data-testid="notify-done">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-lane-green" aria-hidden="true" />
              <span>You're on the list. We'll message you the day we launch near you.</span>
            </p>
          ) : (
            <form onSubmit={notify} noValidate>
              <label htmlFor="notify-name" className="block text-[13px] font-bold text-lane-ink">Name</label>
              <input
                id="notify-name"
                type="text"
                autoComplete="name"
                placeholder="First and last name"
                value={values.name}
                disabled={state === "sending"}
                aria-invalid={Boolean(errors.name)}
                onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))}
                className={`${field} ${errors.name ? "lane-input-error" : ""}`}
              />
              {errors.name ? <p className="mt-1 text-[13px] text-red-600">{errors.name}</p> : null}
              <label htmlFor="notify-phone" className="mt-4 block text-[13px] font-bold text-lane-ink">Mobile number</label>
              <input
                id="notify-phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="10-digit mobile number"
                value={values.phone}
                disabled={state === "sending"}
                aria-invalid={Boolean(errors.phone)}
                onChange={(e) => setValues((v) => ({ ...v, phone: e.target.value }))}
                className={`${field} ${errors.phone ? "lane-input-error" : ""}`}
              />
              {errors.phone ? <p className="mt-1 text-[13px] text-red-600">{errors.phone}</p> : null}
              {submitError ? <p role="alert" className="lane-note-error mt-4">{submitError}</p> : null}
              <button type="submit" disabled={state === "sending"} data-testid="notify-button" className="lane-btn-primary lane-btn-lg lane-btn-block mt-5">
                {state === "sending" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                Notify me
              </button>
            </form>
          )}
        </section>

        {cheapest != null || beginner ? (
          <section className="mt-8 text-center" data-testid="zone-summary">
            <h2 className="lane-h3">What you'll get when we arrive</h2>
            <p className="lane-body mt-2">
              {cheapest != null ? `Courses from ${price(cheapest)}. ` : ""}
              {beginner ? `Beginner course: ${beginner.totalLessons || beginner.duration} lessons, ${price(beginner.price)}.` : ""}
            </p>
          </section>
        ) : null}

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => {
              // A fresh start on page 1: no point left behind for /book to re-check (that sent the visitor straight back here).
              setForm({ latitude: null, longitude: null, areaId: null, areaName: null, serviceable: false, inActivationZone: false, dpOffer: null });
              navigate("/book");
            }}
            className="lane-btn-secondary lane-btn-lg lane-btn-block sm:w-auto"
          >
            Try another location
          </button>
          <Link to="/" className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto">
            Back to home
          </Link>
        </div>
      </div>
    </div>
  );
}
