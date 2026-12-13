import { useNavigate } from "react-router-dom";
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
        <p className="lane-eyebrow">Times unavailable</p>
        <h1 className="lane-h1 mt-2">Someone beat you to those times</h1>
        <p className="lane-body mx-auto mt-3 max-w-xl">
          {holdSentence(holdMinutes)}, and another learner booked yours first. No payment was taken.
        </p>

        <div className="lane-card mt-8 space-y-3 text-left text-[14px] leading-[1.35] text-lane-slate">
          <p className="flex gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B7791F]" aria-hidden="true" />
            Your course and licence choices are saved.
          </p>
          <p className="flex gap-2">
            <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-lane-ink" aria-hidden="true" />
            If any amount was deducted, it's refunded automatically.
          </p>
        </div>

        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => navigate("/book")}
            className="lane-btn-primary lane-btn-lg lane-btn-block sm:w-auto"
          >
            Pick new times
          </button>
          <button
            type="button"
            onClick={() => document.querySelector('[data-testid="talk-to-expert"]')?.click()}
            className="lane-btn-secondary lane-btn-lg lane-btn-block text-center sm:w-auto"
          >
            Talk to an expert
          </button>
        </div>
      </div>
    </div>
  );
}