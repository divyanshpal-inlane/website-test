import { useEffect, useState } from "react";
import { Helmet } from "react-helmet-async";
import TalkToExpertButton from "./TalkToExpertButton";
import { trackExit } from "../../utils/journeyEvents";
import { useLocation } from "react-router-dom";
import { useBooking } from "../../context/BookingContext";
import { checkFunnelPurchase } from "../../services/bookingApi";
import { getFunnelSessionId } from "../../utils/funnelTracking";

export function BookingPurchaseGate({ children }) {
  const { form, setForm } = useBooking();
  const { key, pathname } = useLocation();
  const session = getFunnelSessionId();
  const signedUp = form.entrySession === session;
  const [checked, setChecked] = useState(null);
  const [lock, setLock] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const confirmation = pathname === "/book/success" || pathname === "/book/down-payment/thank-you" || pathname === "/book/callback-thanks";

  useEffect(() => {
    const onLocked = (event) => setLock({ session: getFunnelSessionId(), message: event.detail });
    window.addEventListener("funnel-purchase-complete", onLocked);
    const onCallback = (event) => setLock({ session: getFunnelSessionId(), message: event.detail, kind: "callback" });
    window.addEventListener("funnel-callback-requested", onCallback);
    return () => {
      window.removeEventListener("funnel-purchase-complete", onLocked);
      window.removeEventListener("funnel-callback-requested", onCallback);
    };
  }, []);

  useEffect(() => {
    if (confirmation || lock?.session === session) return;
    let current = true;
    const verify = async () => {
      setError("");
      try {
        const status = await checkFunnelPurchase();
        if (current && status?.locked && status.kind === "callback") {
          setLock({ session, message: status.message, kind: "callback" });
        } else if (current) setChecked(key);
      } catch (issue) {
        if (!current) return;
        if (issue.code === "lead_required") {
          // A tab can still have a signup cached after switching Supabase projects.
          if (signedUp && (pathname === "/book" || pathname === "/book/schedule")) {
            setForm({ entrySession: null });
          }
          setChecked(key);
        } else if (issue.code !== "purchase_complete") setError(issue.message);
      }
    };
    void verify();
    window.addEventListener("focus", verify);
    return () => {
      current = false;
      window.removeEventListener("focus", verify);
    };
  }, [confirmation, key, lock, retry, session, signedUp]);

  if (lock?.session === session && !confirmation) {
    return <main className="lane-shell p-8"><div className="lane-card mx-auto max-w-xl" role="status"><h1 className="lane-h2">{lock.kind === "callback" ? "Callback already requested" : "Purchase complete"}</h1><p className="lane-body mt-3">{lock.message}</p>{lock.kind === "callback" && <a href={import.meta.env.BASE_URL} className="lane-btn-primary mt-5">Back to home</a>}</div></main>;
  }
  if (!confirmation && checked !== key) {
    return <main className="lane-shell p-8" role="status">{error ? <><p>{error}</p><button className="lane-btn-secondary mt-3" onClick={() => setRetry((n) => n + 1)}>Try again</button></> : "Checking your booking…"}</main>;
  }
  return children;
}

/** Shared metadata, expert contact, and exit tracking for the active booking screens. */
export default function BookingChrome() {
  useEffect(() => {
    const onHide = () => {
      void trackExit();
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);
  return (
    <>
      {/* The booking pages are a private journey, not pages for search results: they are kept out of the index. */}
      <Helmet>
        <title>Book Driving Lessons Online in Bangalore | Lane</title>
        <meta name="description" content="Pick your course, lesson times and pickup point. See live availability and book car driving lessons in Bengaluru online." />
        <meta name="robots" content="noindex, follow" />
      </Helmet>
      <TalkToExpertButton />
    </>
  );
}
