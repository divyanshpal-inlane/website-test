import { useEffect, useRef, useState } from "react";
import { Clock } from "lucide-react";

/**
 * "Held for 14:32" countdown for a Phase 3 soft hold. The server is the source
 * of truth (create-booking re-checks the hold); this only tells the customer
 * when to pick again. Calls `onExpired` exactly once when time runs out.
 *
 * UI-only restyle.
 */
export default function HoldTimer({ expiresAt, onExpired }) {
  const [now, setNow] = useState(() => Date.now());
  const firedRef = useRef(false);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const remainingMs = Math.max(0, Date.parse(expiresAt) - now);
  const expired = !Number.isFinite(remainingMs) || remainingMs <= 0;

  useEffect(() => {
    if (expired && !firedRef.current) {
      firedRef.current = true;
      onExpiredRef.current?.();
    }
  }, [expired]);

  if (expired) {
    return (
      <p role="alert" className="lane-note-warn">
        Your hold on these lesson times has expired. Please pick your times again.
      </p>
    );
  }

  const totalSec = Math.ceil(remainingMs / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  return (
    <div>
      <p
        role="timer"
        className="inline-flex items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-palelime px-4 py-2 text-[13px] leading-[1.35] text-lane-ink"
      >
        <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          Your slots are held for{" "}
          <span className="font-extrabold tabular-nums">{mm}:{ss}</span>
        </span>
      </p>
    </div>
  );
}