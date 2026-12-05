import { useEffect, useRef, useState } from "react";
import { BadgeCheck, Check } from "lucide-react";
import { formatINR } from "../../services/bookingApi";
import { LL_SELF_ARRANGE_ENABLED } from "../../config/journey";
import { LL_WARNING } from "./LicenceRequirementNotice";

export const BUNDLE_CODE = "rto_4w_ll_dl";
export const LL_CODE = "rto_4w_ll";

/**
 * The licence service for a customer with no 4-wheeler licence who wants classes (the "Add-ons" block of page 2).
 *
 *   - 4W LL+DL is the only service offered, and it is selected by default.
 *   - Taking it off opens a popup: it is needed to learn to drive, so the customer picks "Only 4W LL", "Bring my own LL",
 *     or keeps it.
 *   - "Only 4W LL" comes straight back to this page with the LL shown here as the selected add-on.
 *   - "Bring my own LL" removes the licence service from the price; the customer pays for the course and our team
 *     contacts them (the lead goes to the CRM from the server after payment).
 *
 * Prices come from the server's quote; nothing is decided here.
 */
export default function LicenceServiceSection({ quote, loading, selected = [], arrangesOwnLL = false, onSelect, onOwn }) {
  const [confirming, setConfirming] = useState(false);
  const offers = quote?.offers || [];
  // While the customer brings their own LL the server's quote has no licence offers, so the last known ones are kept to
  // let them switch back.
  const known = useRef({});
  const foundBundle = offers.find((o) => o.code === BUNDLE_CODE);
  const foundLl = offers.find((o) => o.code === LL_CODE);
  if (foundBundle) known.current.bundle = foundBundle;
  if (foundLl) known.current.ll = foundLl;
  const bundle = foundBundle || known.current.bundle;
  const ll = foundLl || known.current.ll;
  const own = LL_SELF_ARRANGE_ENABLED && arrangesOwnLL;
  const chosen = own ? "own" : selected.includes(BUNDLE_CODE) ? "bundle" : selected.includes(LL_CODE) ? "ll" : null;
  const llPrice = ll ? ll.listPrice ?? ll.price : null;

  useEffect(() => {
    if (!confirming) return undefined;
    const onKey = (e) => e.key === "Escape" && setConfirming(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirming]);

  if (!quote) return null;

  const Card = ({ title, description, price, note, selectedNow, onClick, testId }) => (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selectedNow}
      data-testid={testId}
      disabled={!onClick}
      className={`w-full rounded-[18px] border-[1.5px] border-lane-ink p-4 text-left transition ${selectedNow ? "bg-lane-palelime shadow-sticker" : "bg-white shadow-sticker-sm"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[16px] font-extrabold text-lane-ink">{title}</h3>
          {description ? <p className="lane-meta mt-1">{description}</p> : null}
          {note ? <p className="mt-2 text-[12px] text-lane-grey">{note}</p> : null}
        </div>
        {selectedNow ? (
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-green text-white">
            <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" />
          </span>
        ) : null}
      </div>
      {price != null ? (
        <p className="mt-3 text-[18px] font-extrabold text-lane-ink">
          {formatINR(price)}
        </p>
      ) : null}
    </button>
  );

  return (
    <section className="lane-card" data-testid="licence-service">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-cyan">
          <BadgeCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="lane-eyebrow">Add-ons</p>
          <h2 className="lane-h2 mt-1">Your licence service</h2>
          <p className="lane-body mt-1">
            A Learner's Licence is needed before you can start driving lessons. We've added it for you. Our RTO team handles the application, documents and RTO support.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {chosen === "bundle" && bundle ? (
          <Card
            testId="licence-bundle"
            title={bundle.name}
            description={bundle.description}
            price={bundle.price}
            selectedNow
            onClick={() => setConfirming(true)}
          />
        ) : null}

        {chosen === "ll" && ll ? (
          <>
            <Card testId="licence-ll" title={ll.name} description={ll.description} price={llPrice} selectedNow />
            {bundle ? (
              <button type="button" data-testid="licence-switch-bundle" onClick={() => onSelect(BUNDLE_CODE)} className="text-[13px] font-bold text-lane-ink underline underline-offset-2">
                Switch to {bundle.name} ({formatINR(bundle.price)})
              </button>
            ) : null}
          </>
        ) : null}

        {chosen === "own" ? (
          <>
            <div className="rounded-[18px] border-[1.5px] border-lane-ink bg-lane-palelime p-4 shadow-sticker" data-testid="licence-own">
              <h3 className="text-[16px] font-extrabold text-lane-ink">You're bringing your own Learner's Licence</h3>
              <p className="lane-meta mt-1">You pay for your course now. After you pay, our team will contact you to schedule your classes.</p>
              <p className="lane-note-warn mt-3" data-testid="ll-warning">{LL_WARNING}</p>
            </div>
            <button type="button" data-testid="licence-switch-bundle" onClick={() => onSelect(BUNDLE_CODE)} className="text-[13px] font-bold text-lane-ink underline underline-offset-2">
              Choose {bundle?.name || "4W LL+DL"} instead{bundle ? ` (${formatINR(bundle.price)})` : ""}
            </button>
          </>
        ) : null}
      </div>
      {loading ? <p className="mt-3 text-[12px] text-lane-warm">Updating…</p> : null}

      {confirming && (
        <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-black/40 p-3 sm:items-center" onClick={() => setConfirming(false)} data-testid="licence-dialog-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Remove 4W LL+DL"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[20px] border-[1.5px] border-lane-ink bg-white p-5 shadow-sticker"
            data-testid="licence-dialog"
          >
            <h2 className="lane-h3">Remove {bundle?.name || "4W LL+DL"}?</h2>
            <p className="lane-body mt-2">
              You are removing {bundle?.name || "4W LL+DL"}, which is necessary for learning to drive. If you want, you can opt for:
            </p>
            <div className="mt-4 space-y-3">
              {ll ? (
                <button
                  type="button"
                  data-testid="licence-opt-ll"
                  onClick={() => {
                    setConfirming(false);
                    onSelect(LL_CODE);
                  }}
                  className="lane-btn-secondary lane-btn-lg lane-btn-block justify-between"
                >
                  <span>Only {ll.name}</span>
                  <span>{formatINR(llPrice)}</span>
                </button>
              ) : null}
              {LL_SELF_ARRANGE_ENABLED ? (
                <button
                  type="button"
                  data-testid="licence-opt-own"
                  onClick={() => {
                    setConfirming(false);
                    onOwn();
                  }}
                  className="lane-btn-secondary lane-btn-lg lane-btn-block"
                >
                  Bring my own LL
                </button>
              ) : null}
              <button type="button" data-testid="licence-opt-keep" onClick={() => setConfirming(false)} className="lane-btn-primary lane-btn-lg lane-btn-block">
                Keep {bundle?.name || "4W LL+DL"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
