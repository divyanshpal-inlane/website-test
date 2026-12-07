import { formatINR } from "../../services/bookingApi";

/** Live payment summary from the server's quote: course fee, mandatory and optional RTO lines, discount, total.
 *  UI-only restyle.
 */
export default function PaymentSummary({ quote, loading }) {
  if (!quote) return null;
  const { course, lines = [], summary } = quote;
  const rows = [];
  if (quote.includesClasses && course) rows.push({ key: "course", label: course.name, tag: "Course", amount: course.price });
  for (const l of lines) {
    // Only what is charged is listed: a service that is included in another one (price 0) is not shown.
    if (l.includedIn || !(Number(l.price) > 0)) continue;
    rows.push({
      key: l.code,
      label: l.name,
      tag: l.mandatory ? "Required" : null,
      note: l.includedIn ? `Included in ${l.includedIn}` : null,
      amount: l.price,
    });
  }
  const empty = rows.length === 0;
  return (
    <section className="lane-card" data-testid="payment-summary" aria-live="polite">
      <h2 className="lane-eyebrow">Order summary</h2>
      {empty ? (
        <p className="lane-meta mt-2">Nothing selected yet.</p>
      ) : (
        <ul className="mt-3">
          {rows.map((r) => (
            <li
              key={r.key}
              className="flex items-start justify-between gap-3 border-b border-lane-hairline py-2.5 text-[14px] last:border-b-0"
              data-testid={`summary-${r.key}`}
            >
              <span className="min-w-0 text-lane-slate">
                <span className="font-semibold text-lane-ink">{r.label}</span>
                {r.tag ? (
                  <span
                    className={`ml-2 inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      r.tag === "Required"
                        ? "border-lane-ink/15 bg-lane-palelime text-lane-ink"
                        : "border-lane-hairline bg-white text-lane-grey"
                    }`}
                  >
                    {r.tag}
                  </span>
                ) : null}
                {r.note ? <span className="ml-2 text-[12px] text-lane-warm">{r.note}</span> : null}
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-lane-ink">{r.note ? "—" : formatINR(r.amount)}</span>
            </li>
          ))}
          {summary?.discount > 0 ? (
            <li className="flex justify-between border-b border-lane-hairline py-2.5 text-[14px] font-semibold text-lane-ink last:border-b-0">
              <span>Discount</span>
              <span className="tabular-nums">-{formatINR(summary.discount)}</span>
            </li>
          ) : null}
        </ul>
      )}
      <div className="mt-3 flex items-center justify-between border-t-[1.5px] border-lane-ink pt-3">
        <span className="text-[15px] font-bold text-lane-ink">Total</span>
        <span className="text-[22px] font-extrabold leading-none tabular-nums text-lane-ink" data-testid="summary-total">
          {formatINR(summary?.total ?? 0)}
        </span>
      </div>
      {loading ? <p className="mt-2 text-[12px] text-lane-warm">Updating…</p> : null}
    </section>
  );
}