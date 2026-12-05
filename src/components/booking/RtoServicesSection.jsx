import { BadgeCheck, Check, Lock } from "lucide-react";
import { formatINR } from "../../services/bookingApi";

/**
 * RTO services for the current journey, straight from the server's quote: mandatory ones are locked on (with the reason),
 * optional ones can be ticked and unticked. Nothing is decided here: the server picks what is offered, what is
 * mandatory and what it costs, and re-checks it when the booking is created.
 *
 * UI-only restyle.
 */
export default function RtoServicesSection({ quote, loading, selected, onToggle, onChoose, singleChoice = false, licenceFirst = false, service }) {
  const offers = quote?.offers || [];
  if (!quote) return null;
  if (offers.length === 0) {
    // RTO-only with nothing eligible is worth saying out loud; for classes journeys no RTO service simply applies.
    if (service !== "RTO_ONLY") return null;
    return (
      <section className="lane-card">
        <h2 className="lane-h3">RTO services</h2>
        <p className="lane-meta mt-2">
          Based on your licence details there is no RTO service you need to buy right now. If you think this is wrong, go back and check your answers or contact us.
        </p>
      </section>
    );
  }
  const mandatoryCount = offers.filter((o) => o.mandatory).length;
  return (
    <section className="lane-card" data-testid="rto-section">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-cyan">
          <BadgeCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="lane-eyebrow">Add-ons</p>
          <h2 className="lane-h2 mt-1">{service === "RTO_ONLY" ? "Choose your RTO services" : "RTO services"}</h2>
          <p className="lane-body mt-1">
            {singleChoice ? "Pick one. " : mandatoryCount > 0 ? "Services marked Required are needed for your plan and are added for you. " : ""}
            Our team handles the application, documents and RTO support.
          </p>
          {licenceFirst ? (
            <p className="lane-note-warn mt-3" data-testid="ll-first-note">
              The RTO does not allow anyone to learn driving without a learner's licence. So we will first get you a learner's licence, and then our team will schedule your classes.
            </p>
          ) : null}
        </div>
      </div>

      {!singleChoice && mandatoryCount > 0 && (
        <p className="lane-meta mt-3 flex flex-wrap items-center gap-2" data-testid="rto-legend">
          <span className="inline-flex items-center gap-1 rounded-full border-[1.2px] border-lane-ink bg-lane-palelime px-2 py-0.5 font-semibold text-lane-ink">
            <Lock className="h-3 w-3" aria-hidden="true" /> Required
          </span>
          <span>added for you and cannot be removed</span>
          <span className="rounded-full border border-lane-hairline bg-white px-2 py-0.5 font-semibold text-lane-grey">Optional</span>
          <span>tick it if you want it</span>
        </p>
      )}
      {(quote.notes || []).map((n) => (
        <p key={n} className="lane-note-warn mb-3 mt-3">{n}</p>
      ))}
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {offers.map((o) => {
          const active = singleChoice ? (selected || []).includes(o.code) : o.mandatory || (selected || []).includes(o.code);
          const locked = o.mandatory && !singleChoice;
          const listed = singleChoice && o.includedIn;
          const included = Boolean(o.includedIn);
          return (
            <button
              key={o.code}
              type="button"
              disabled={locked}
              aria-pressed={active}
              data-testid={`rto-${o.code}`}
              data-mandatory={o.mandatory ? "true" : "false"}
              onClick={() => (singleChoice ? onChoose(o.code) : onToggle(o.code))}
              className={`rounded-[18px] border-[1.5px] border-lane-ink p-4 text-left transition ${
                locked
                  ? "cursor-not-allowed bg-lane-palelime shadow-sticker"
                  : active
                    ? "bg-lane-palelime shadow-sticker"
                    : "bg-white shadow-sticker-sm hover:-translate-y-0.5 hover:shadow-sticker"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[16px] font-extrabold text-lane-ink">{o.name}</h3>
                    {!locked ? null : (
                      <span className="rounded-full border border-lane-ink/15 bg-white px-2 py-0.5 text-[11px] font-semibold text-lane-ink">Required - cannot be removed</span>
                    )}
                  </div>
                  {o.description ? <p className="lane-meta mt-1">{o.description}</p> : null}
                  {o.reason ? <p className="mt-2 text-[12px] text-lane-grey">{o.reason}</p> : null}
                </div>
                {locked ? (
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-ink text-white" aria-label="Required">
                    <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                ) : active ? (
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-lane-green text-white">
                    <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" />
                  </span>
                ) : (
                  <span className="h-6 w-6 shrink-0 rounded-full border-[1.5px] border-lane-hairline" />
                )}
              </div>
              <p className="mt-3 text-[18px] font-extrabold text-lane-ink">
                {included && !listed ? <span className="text-[13px] font-semibold text-lane-grey">Included in {o.includedIn}</span> : formatINR(listed ? o.listPrice ?? o.price : o.price)}
                {o.placeholderPrice && !included ? <span className="ml-2 text-[12px] font-normal text-lane-warm">indicative price</span> : null}
              </p>
            </button>
          );
        })}
      </div>
      {loading ? <p className="mt-3 text-[12px] text-lane-warm">Updating…</p> : null}
    </section>
  );
}