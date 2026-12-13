import { useEffect, useRef, useState } from "react";
import { BadgeCheck, Check } from "lucide-react";
import { formatINR } from "../../services/bookingApi";
import { LL_SELF_ARRANGE_ENABLED } from "../../config/journey";

export const BUNDLE_CODE = "rto_4w_ll_dl";
export const LL_CODE = "rto_4w_ll";

/**
 * The licence help for a customer with no car licence who wants lessons (page 2).
 *
 *   - "Learner's + driving licence" is offered first and selected by default.
 *   - "Change" opens a popup, "How do you want to handle your licence?", with the three ways (each with its price):
 *     learner's + driving licence (recommended), learner's licence only, or "I'll get my own LL". Nothing changes until "Save".
 *   - "I'll get my own LL" removes the licence help from the price; the customer pays for the course and we plan the lessons once
 *     their LL is ready (the lead goes to the CRM from the server after payment).
 *
 * Prices come from the server's quote; nothing is decided here. The names are the display names (utils/courseDisplay.js).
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
  // The choice made in the popup, applied by "Save".
  const [pick, setPick] = useState(null);

  useEffect(() => {
    if (!confirming) return undefined;
    const onKey = (e) => e.key === "Escape" && setConfirming(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirming]);

  if (!quote) return null;

  const open = () => {
    setPick(chosen || "bundle");
    setConfirming(true);
  };
  const save = () => {
    setConfirming(false);
    if (pick === chosen) return;
    if (pick === "ll") onSelect(LL_CODE);
    else if (pick === "own") onOwn();
    else onSelect(BUNDLE_CODE);
  };

  const Card = ({ title, description, price, testId }) => (
    <div className="w-full rounded-[18px] border-[1.5px] border-lane-ink bg-lane-palelime p-4 text-left shadow-sticker" data-testid={testId}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[16px] font-extrabold text-lane-ink">{title}</h3>
          {description ? <p className="lane-meta mt-1">{description}</p> : null}
        </div>
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-green text-white">
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" />
        </span>
      </div>
      <div className="mt-3 flex items-center justify-between gap-3">
        <p className="text-[18px] font-extrabold text-lane-ink">{price != null ? formatINR(price) : null}</p>
        <button type="button" onClick={open} data-testid="licence-change" className="text-[13px] font-bold text-lane-ink underline underline-offset-2">
          Change
        </button>
      </div>
    </div>
  );

  const options = [
    bundle ? { key: "bundle", testId: "licence-opt-bundle", title: bundle.name, price: bundle.price, line: "We do it all, LL now and DL test later.", tag: "Recommended" } : null,
    ll ? { key: "ll", testId: "licence-opt-ll", title: ll.name, price: llPrice, line: "We get your LL made; you handle the DL test." } : null,
    // Bring my own LL is built last: until then it is listed as "Coming soon" and cannot be picked.
    { key: "own", testId: "licence-opt-own", title: "I'll get my own LL", price: 0, line: "You arrange it; we schedule lessons once it's ready.", comingSoon: !LL_SELF_ARRANGE_ENABLED },
  ].filter(Boolean);

  return (
    <section className="lane-card" data-testid="licence-service">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-cyan">
          <BadgeCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="lane-eyebrow">Licence help</p>
          <h2 className="lane-h2 mt-1">We've added licence help for you</h2>
          <p className="lane-body mt-1">
            You need a learner's licence before your first lesson. We handle the forms, documents and RTO visits.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {chosen === "bundle" && bundle ? <Card testId="licence-bundle" title={bundle.name} description={bundle.description} price={bundle.price} /> : null}

        {chosen === "ll" && ll ? <Card testId="licence-ll" title={ll.name} description={ll.description} price={llPrice} /> : null}

        {chosen === "own" ? (
          <>
            <div className="rounded-[18px] border-[1.5px] border-lane-ink bg-lane-palelime p-4 shadow-sticker" data-testid="licence-own">
              <h3 className="text-[16px] font-extrabold text-lane-ink">You're getting your own learner's licence</h3>
              <p className="lane-meta mt-1">
                Pay for your course now. Once your LL is ready, share it in the Lane app or on WhatsApp and we'll plan your lessons.
              </p>
            </div>
            {bundle ? (
              <button type="button" data-testid="licence-switch-bundle" onClick={() => onSelect(BUNDLE_CODE)} className="text-[13px] font-bold text-lane-ink underline underline-offset-2">
                Changed your mind? Add {bundle.name.charAt(0).toLowerCase()}{bundle.name.slice(1)} ({formatINR(bundle.price)})
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      {loading ? <p className="mt-3 text-[12px] text-lane-warm">Updating…</p> : null}

      {confirming && (
        <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-black/40 p-3 sm:items-center" onClick={() => setConfirming(false)} data-testid="licence-dialog-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="How do you want to handle your licence?"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[20px] border-[1.5px] border-lane-ink bg-white p-5 shadow-sticker"
            data-testid="licence-dialog"
          >
            <h2 className="lane-h3">How do you want to handle your licence?</h2>
            <div className="mt-4 space-y-3" role="radiogroup" aria-label="Licence help">
              {options.map((o) => {
                const active = pick === o.key;
                return (
                  <button
                    key={o.key}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-disabled={o.comingSoon ? "true" : undefined}
                    disabled={o.comingSoon}
                    data-testid={o.testId}
                    onClick={() => !o.comingSoon && setPick(o.key)}
                    className={`w-full rounded-[16px] border-[1.5px] p-3.5 text-left transition ${o.comingSoon ? "cursor-not-allowed border-lane-hairline bg-lane-inset opacity-70" : active ? "border-lane-green bg-lane-palelime shadow-sticker" : "border-lane-ink bg-white shadow-sticker-sm"}`}
                  >
                    <span className="flex items-start justify-between gap-3">
                      <span className="min-w-0">
                        <span className="block text-[15px] font-extrabold text-lane-ink">
                          {o.title}
                          {o.tag ? <span className="ml-2 inline-flex rounded-full border border-lane-ink/15 bg-lane-lime px-2 py-0.5 text-[11px] font-semibold">{o.tag}</span> : null}
                          {o.comingSoon ? <span className="ml-2 inline-flex rounded-full border border-lane-ink/15 bg-white px-2 py-0.5 text-[11px] font-semibold" data-testid="own-ll-coming-soon">Coming soon</span> : null}
                        </span>
                        <span className="mt-0.5 block text-[12px] text-lane-grey">{o.line}</span>
                      </span>
                      {o.comingSoon ? null : <span className="shrink-0 text-[15px] font-extrabold tabular-nums text-lane-ink">{formatINR(o.price)}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            <button type="button" data-testid="licence-save" onClick={save} className="lane-btn-primary lane-btn-lg lane-btn-block mt-5">
              Save
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
