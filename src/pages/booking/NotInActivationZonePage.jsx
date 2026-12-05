import { useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { GraduationCap, MapPinOff } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { formatINR } from "../../services/bookingApi";
import { displayLocation } from "../../utils/locationLabel";

/**
 * Where a visitor lands when their location is not in our activation zone. Nothing can be booked here: we show what we
 * teach, and say that once we start coming to their area they can opt in to any of these courses.
 *
 * UI-only restyle.
 */
export default function NotInActivationZonePage() {
  const navigate = useNavigate();
  const { form, setForm } = useBooking();
  const { config, loading } = useBookingConfig();
  const courses = config?.courses || [];
  const place = displayLocation(form);

  // Nobody gets here without a location that was checked.
  useEffect(() => {
    if (!place) navigate("/book", { replace: true });
  }, [place, navigate]);
  if (!place) return null;

  return (
    <div className="lane-shell min-h-[70vh] pb-8" data-testid="not-in-zone">
      <div className="mx-auto w-full max-w-[1120px] px-4 py-10 sm:px-6 sm:py-14">
        <div className="text-center">
          <div className="mx-auto mb-5 grid h-[72px] w-[72px] place-items-center rounded-full border-[1.5px] border-lane-ink bg-lane-yellow text-lane-ink shadow-sticker">
            <MapPinOff className="h-8 w-8" aria-hidden="true" />
          </div>
          <p className="lane-eyebrow">Not in your area yet</p>
          <h1 className="lane-h1 mx-auto mt-2 max-w-2xl">We're coming to your area soon</h1>
          <p className="lane-body mx-auto mt-3 break-words">{place}</p>
          <p className="lane-body mx-auto mt-4 max-w-xl">
            We don't teach in your area just yet. Have a look at our courses below. As soon as we start driving there, you can join any of them.
          </p>
        </div>

        <section className="mt-10">
          <div className="mb-3 flex items-start gap-3">
            <span className="lane-roundel lane-roundel-lime">
              <GraduationCap className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <p className="lane-eyebrow">Courses</p>
              <h2 className="lane-h2 mt-1">Our courses</h2>
            </div>
          </div>
          {loading ? (
            <p className="lane-meta">Loading courses…</p>
          ) : courses.length === 0 ? (
            <p className="lane-note">Our courses will be listed here soon.</p>
          ) : (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {courses.map((c) => (
                <li
                  key={c.id}
                  data-testid="zone-course"
                  className="rounded-[18px] border-[1.5px] border-lane-ink bg-white p-4 shadow-sticker-sm"
                >
                  <h3 className="text-[17px] font-extrabold text-lane-ink">{c.name}</h3>
                  <p className="lane-meta mt-1">
                    {c.description || `${c.totalLessons || c.duration} lessons${c.duration ? ` · ${c.duration} hours` : ""}`}
                  </p>
                  {c.description ? (
                    <p className="mt-0.5 text-[12px] text-lane-warm">
                      {c.totalLessons || c.duration} lessons{c.duration ? ` · ${c.duration} hours` : ""}
                    </p>
                  ) : null}
                  <p className="mt-3 text-[20px] font-extrabold text-lane-ink">
                    {c.price > 0 ? formatINR(c.price) : "Price on request"}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => {
              // A fresh start on page 1: no point left behind for /book to re-check (that sent the visitor straight back here).
              setForm({ latitude: null, longitude: null, areaId: null, areaName: null, serviceable: false, inActivationZone: false, dpOffer: null });
              navigate("/book");
            }}
            className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto"
          >
            Try another location
          </button>
          <Link
            to="/"
            className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto"
          >
            Back to home
          </Link>
        </div>
      </div>
    </div>
  );
}