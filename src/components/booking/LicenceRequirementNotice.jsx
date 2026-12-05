import { BadgeCheck } from "lucide-react";
import { LL_SELF_ARRANGE_ENABLED } from "../../config/journey";

export const LL_WARNING = "If you are unable to arrange your Learner's Licence, we may need to change or cancel your selected slot.";

/**
 * The Learner's Licence requirement, for a customer with no 4-wheeler licence who wants classes:
 * an LL is mandatory before driving lessons start. They can say they will arrange it themselves, and are warned what
 * happens if they cannot. No price, no payment logic: it only records the customer's statement.
 */
export default function LicenceRequirementNotice({ arrangesOwnLL, onChange }) {
  return (
    <div className="lane-card" data-testid="ll-requirement">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-lavender">
          <BadgeCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="lane-h3">A Learner's Licence (LL) is required</h2>
          <p className="lane-body mt-2">
            {LL_SELF_ARRANGE_ENABLED
              ? "You need a Learner's Licence before you can start driving lessons. Pick an RTO service below and we will get it for you, or tell us you will arrange it yourself."
              : "You need a Learner's Licence before you can start driving lessons. Pick an RTO service below and we will get it for you."}
          </p>
          {LL_SELF_ARRANGE_ENABLED ? (
          <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-[14px] font-semibold text-lane-ink">
            <input
              type="checkbox"
              checked={Boolean(arrangesOwnLL)}
              onChange={(e) => onChange(e.target.checked)}
              className="h-4 w-4 accent-lane-ink"
              data-testid="ll-own-toggle"
            />
            I will arrange my Learner's Licence myself
          </label>
          ) : null}
          {LL_SELF_ARRANGE_ENABLED && arrangesOwnLL ? (
            <p className="lane-note-warn mt-3" data-testid="ll-warning">{LL_WARNING}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
