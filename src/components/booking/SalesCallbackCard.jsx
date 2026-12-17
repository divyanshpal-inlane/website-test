import { useState } from "react";
import { PhoneCall } from "lucide-react";
import { formatPhone } from "../../utils/formatPhone";
import CallbackRequestButton from "./CallbackRequestButton";

export default function SalesCallbackCard({ reason, answers, phone }) {
  const [declined, setDeclined] = useState(false);
  const shown = formatPhone(phone);
  const ownLl = reason === "own_ll";

  return (
    <section className="lane-card" data-testid="sales-callback" data-reason={reason}>
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-green">
          <PhoneCall className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="lane-h3">Let's sort this on a quick call</h2>
          <p className="lane-body mt-2">
            {ownLl
              ? "Since you'll arrange your own learner's licence, we'll call you"
              : "Licences from other states need a few extra checks. We'll call you"}{shown ? ` on ${shown}` : ""} and plan your next steps together.
          </p>
          <div className="mt-4" data-testid="callback-ask">
            <p className="text-[14px] font-bold text-lane-ink">Please confirm that you want us to call you.</p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <CallbackRequestButton
                origin="licence"
                reason={reason}
                answers={answers}
                label="Call me back"
                testId="callback-confirm-yes"
                icon={<PhoneCall className="h-4 w-4" aria-hidden="true" />}
                className="lane-btn-primary lane-btn-block sm:w-auto"
              />
              <button type="button" onClick={() => setDeclined(true)} data-testid="callback-confirm-no" className="lane-btn-secondary lane-btn-block sm:w-auto">
                Not now
              </button>
            </div>
            {declined && (
              <p className="lane-meta mt-3" role="status" data-testid="callback-declined">
                No problem, we won't call you. {ownLl ? "You can pick our licence help instead, or " : "You can change your answers above, or "}tap "Call me back" whenever you'd like us to.
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
