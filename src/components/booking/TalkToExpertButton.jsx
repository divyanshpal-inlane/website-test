import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Headphones, MessageCircle, Phone, PhoneCall, X } from "lucide-react";
import { formatPhone } from "../../utils/formatPhone";
import { useBooking } from "../../context/BookingContext";
import { EXPERT_HOURS, EXPERT_PHONE, EXPERT_PHONE_LABEL, TALK_TO_EXPERT_ENABLED, WHATSAPP_URL } from "../../config/journey";
import { currentPageKey } from "../../utils/journeyEvents";
import { trackFunnelEvent } from "../../utils/funnelTracking";

/**
 * Floating "Talk to an expert" button for every booking screen except the confirmation page.
 *
 * What a tap does:
 *   - opens a small sheet (never navigates away, so the customer's selections are untouched);
 *   - "Request a callback" records the request in the funnel event log as the existing `expert_contact_requested` event,
 *     with the journey step it came from (`cta_location` = the page key). The log is attached to the customer's funnel
 *     session (and so to the lead captured at sign-up), which is what a future CRM hook reads. Nothing is sent to a CRM.
 *   - "Call us" is a plain tel: link to the number already in the site footer.
 *
 * Position: bottom-right, above the on-screen controls. Turn it off with VITE_TALK_TO_EXPERT=off.
 */
export default function TalkToExpertButton() {
  const { form } = useBooking();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const phone = form?.customer?.phone || "";
  const name = form?.customer?.name || "";

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // Not on the booking-confirmed page: the booking is done, and the design has nothing floating over the payment summary.
  if (!TALK_TO_EXPERT_ENABLED || pathname === "/book/success" || pathname === "/book/callback-thanks") return null;

  const requestCallback = () => {
    void trackFunnelEvent(
      "expert_contact_requested",
      { cta_location: currentPageKey(), page_type: "booking" },
      { target: `${Date.now()}` },
    );
    setDone(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setDone(false);
          setOpen(true);
        }}
        data-testid="talk-to-expert"
        aria-label="Talk to an expert"
        className="fixed bottom-[5.5rem] right-4 z-[1100] inline-flex h-11 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 text-[13px] font-extrabold text-lane-ink shadow-sticker transition-[bottom,transform,box-shadow] duration-300 hover:-translate-y-0.5 max-sm:[html[data-bottom-bar=hidden]_&]:bottom-4 sm:bottom-6 sm:px-4 sm:right-6 sm:text-[14px]"
        style={{ marginBottom: "env(safe-area-inset-bottom)" }}
      >
        <Headphones className="h-4 w-4" aria-hidden="true" />
        <span className="whitespace-nowrap">Talk to an expert</span>
      </button>

      {open && (
        <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-black/40 p-3 sm:items-center" onClick={() => setOpen(false)} data-testid="expert-sheet-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Talk to an expert"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-[20px] border-[1.5px] border-lane-ink bg-white p-5 shadow-sticker"
            data-testid="expert-sheet"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="lane-h3">Stuck? Talk to a real human</h2>
                <p className="lane-meta mt-1">
                  Questions about courses, licences or timings?{EXPERT_HOURS ? ` We're here ${EXPERT_HOURS}, every day.` : ""}
                </p>
              </div>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="rounded-full p-1.5 text-lane-ink hover:bg-lane-inset">
                <X className="h-4 w-4" />
              </button>
            </div>

            {done ? (
              <p className="lane-note mt-4" data-testid="expert-done">
                Done. Expect a call from us shortly.
              </p>
            ) : phone ? (
              <button type="button" onClick={requestCallback} data-testid="expert-request" className="lane-btn-primary lane-btn-lg lane-btn-block mt-4">
                <PhoneCall className="h-4 w-4" aria-hidden="true" /> Call me back
                <span className="block text-[12px] font-normal opacity-90">We'll call you on {formatPhone(phone)}.</span>
              </button>
            ) : (
              <p className="lane-meta mt-4" data-testid="expert-no-phone">
                Add your name and mobile number on the first step and we can call you back. Or call us right now.
              </p>
            )}

            <a href={`tel:${EXPERT_PHONE}`} data-testid="expert-call" className="lane-btn-secondary lane-btn-lg lane-btn-block mt-3 text-center">
              <Phone className="h-4 w-4" aria-hidden="true" /> Call us · {EXPERT_PHONE_LABEL}
            </a>
            <a href={WHATSAPP_URL} target="_blank" rel="noreferrer" data-testid="expert-whatsapp" className="lane-btn-secondary lane-btn-lg lane-btn-block mt-3 text-center">
              <MessageCircle className="h-4 w-4" aria-hidden="true" /> Chat on WhatsApp
              <span className="block text-[12px] font-normal text-lane-grey">Usually replies in minutes</span>
            </a>
          </div>
        </div>
      )}
    </>
  );
}
