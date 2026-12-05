import { useNavigate } from "react-router-dom";
import { selectionRows } from "../../utils/selectionRows";
import { trackBack } from "../../utils/journeyEvents";
import { LL_WARNING } from "./LicenceRequirementNotice";
import { LL_SELF_ARRANGE_ENABLED } from "../../config/journey";

/**
 * "Your selections" on the review page: what the customer picked, with a way back to change it. Read-only, no prices and
 * nothing about payment.
 */
export default function SelectionsSummary({ form, rtoNames = [] }) {
  const navigate = useNavigate();
  const rows = selectionRows(form, { rtoNames });
  const go = (path) => {
    void trackBack(path);
    navigate(path);
  };
  return (
    <section className="lane-card mb-6" data-testid="selections-summary">
      <div className="flex items-start justify-between gap-3">
        <h2 className="lane-h3">Your selections</h2>
        <div className="flex shrink-0 gap-2">
          <button type="button" onClick={() => go("/book")} data-testid="change-details" className="text-[12px] font-bold text-lane-ink underline underline-offset-2">
            Change details
          </button>
          <button type="button" onClick={() => go("/book/schedule")} data-testid="change-schedule" className="text-[12px] font-bold text-lane-ink underline underline-offset-2">
            Change course &amp; dates
          </button>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="lane-meta mt-3" data-testid="selections-empty">Nothing selected yet. Go back to choose your course and dates.</p>
      ) : (
        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {rows.map((r) => (
            <div key={r.key} className="min-w-0" data-testid={`selection-${r.key}`}>
              <dt className="text-[12px] font-semibold text-lane-grey">{r.label}</dt>
              <dd className="break-words text-[14px] font-bold text-lane-ink">{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {LL_SELF_ARRANGE_ENABLED && form?.arrangesOwnLL === true ? <p className="lane-note-warn mt-3" data-testid="selections-ll-warning">{LL_WARNING}</p> : null}
    </section>
  );
}
