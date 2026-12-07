import { useNavigate, Link } from "react-router-dom";
import { CalendarX2, AlertTriangle, RotateCcw } from "lucide-react";
import { useBookingConfig } from "../../hooks/useBookingConfig";
import { getBookingRules } from "../../services/bookingRules";
import { holdSentence } from "../../utils/holdSentence";

// UI-only restyle.
export default function BookingErrorPage() {
  const navigate = useNavigate();
  const { config } = useBookingConfig();
  const holdMinutes = getBookingRules(config).holdMinutes;

  return (
    <div className="lane-shell min-h-[70vh] pb-8">
      <div className="mx-auto w-full max-w-[820px] px-4 py-10 text-center sm:px-6 sm:py-14">
        <div className="mx-auto mb-5 grid h-[72px] w-[72px] place-items-center rounded-full border-[1.5px] border-lane-ink bg-lane-yellow text-lane-ink shadow-sticker">
          <CalendarX2 className="h-9 w-9" aria-hidden="true" />
        </div>
        <p className="lane-eyebrow">Slots unavailable</p>
        <h1 className="lane-h1 mt-2">Those slots were just taken</h1>
        <p className="lane-body mx-auto mt-3 max-w-xl">
          Someone else grabbed them while you were completing your booking ({holdSentence(holdMinutes)}). No payment was
          taken — pick fresh slots and carry on.
        </p>

        <div className="lane-card mt-8 space-y-3 text-left text-[14px] leading-[1.35] text-lane-slate">
          <p className="flex gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B7791F]" aria-hidden="true" />
            Slots you had picked are no longer guaranteed.
          </p>
          <p className="flex gap-2">
            <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-lane-ink" aria-hidden="true" />
            Your course and add-on selections are still saved.
          </p>
        </div>

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => navigate("/book")}
            className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto"
          >
            Pick new slots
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