import { useEffect } from "react";
import { BadgeCheck, CarFront, Check, FileText, GraduationCap, IdCard, MapPin, Bike } from "lucide-react";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import { SERVICES, derivedFormPatch } from "../../utils/serviceSelection";
import { HOME_STATE_NAME, callbackAnswersFor, emptyTwoWheeler, journeyStep, noLicenceReady } from "../../utils/licenceJourney";
import SalesCallbackCard from "./SalesCallbackCard";

// The first question: "Do you have a 4W license?" (asked once the activation-zone check has passed).
const OPTIONS = [
  {
    value: "dl",
    label: "Yes, a driving licence",
    description: "My car DL is ready. I just need lessons.",
    Icon: IdCard,
    tone: "lane-roundel-yellow",
  },
  {
    value: "ll",
    label: "Yes, a learner's licence",
    description: "My car LL is ready. I'm still learning.",
    Icon: FileText,
    tone: "lane-roundel-cyan",
  },
  {
    value: "none",
    label: "Not yet",
    description: "No worries, we'll help you get one.",
    Icon: CarFront,
    tone: "lane-roundel-lavender",
  },
];

/**
 * Page 1 after the activation-zone check. It only collects answers; what happens next (slots, down payment, the two RTO
 * services, the Sales callback) is decided by the tree in utils/licenceJourney.js, and every price comes from the server.
 *
 *   4W licence?  DL -> classes            LL -> classes   (neither is asked about a 2W licence)
 *                No -> "Do you have a 2W LL/DL?" -> No: licence-first route
 *                                                -> Yes -> "same state?" -> Yes: on to page 2
 *                                                                        -> No: Sales callback
 *
 * UI only: the cards follow the same pattern as the first question.
 */
export default function ServiceQualification({ form, onChange }) {
  const status = form.licences?.["4W"]?.status ?? null;
  const two = form.twoWheeler || emptyTwoWheeler();
  const { step, callbackReason } = journeyStep(form);

  // A 4W licence holder always buys classes; pin the journey (also corrects a stale saved service). "No license" leaves
  // the service to the customer's choice below.
  useEffect(() => {
    if (status !== "dl" && status !== "ll") return;
    if (form.service === SERVICES.CLASSES_ONLY && JSON.stringify(form.vehicles) === '["4W"]') return;
    const next = { ...form, service: SERVICES.CLASSES_ONLY, vehicles: ["4W"], licences: { "4W": form.licences["4W"] } };
    onChange({ service: next.service, vehicles: next.vehicles, licences: next.licences, ...derivedFormPatch(next), rtoSelected: [], addonIds: [] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, form.service, form.vehicles]);

  // A customer with no 4W licence is a course + licence-service customer: pin it as soon as page 1's questions are answered.
  const ready = noLicenceReady(form);
  useEffect(() => {
    if (!ready || form.service === SERVICES.CLASSES_AND_RTO) return;
    const next = { ...form, service: SERVICES.CLASSES_AND_RTO, vehicles: ["4W"] };
    onChange({ service: next.service, vehicles: next.vehicles, ...derivedFormPatch(next), rtoSelected: [], addonIds: [], arrangesOwnLL: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, form.service]);

  const apply = (patch) => {
    const next = { ...form, ...patch };
    onChange({ ...patch, ...derivedFormPatch(next), rtoSelected: [], addonIds: [], arrangesOwnLL: false, callbackNoted: false, callbackTime: null, callbackNeedsTime: false });
  };

  const chooseLicence = (value) => {
    if (value === status) return;
    // The state is never asked, so it stays empty. Everything after the licence answer starts again.
    const licences = { "4W": { status: value, state: null } };
    apply({ service: value === "none" ? null : SERVICES.CLASSES_ONLY, vehicles: ["4W"], licences, twoWheeler: emptyTwoWheeler() });
    void trackFunnelEvent("dl_status_selected", { dl_status: `4W_${value}` }, { target: `4W_${value}` });
  };

  // "Do you have a 2W LL/DL?": a 2W fact, kept apart from the 4W answer. Changing it restarts what follows it.
  const chooseTwoWheeler = (has) => {
    if (has === two.has) return;
    void trackFunnelEvent("licence_answers_selected", { has_2w_licence: has }, { target: String(Date.now()) });
    apply({ twoWheeler: { has, sameState: null }, ...(status === "none" ? { service: null } : {}) });
  };

  const chooseSameState = (sameState) => {
    if (sameState === two.sameState) return;
    void trackFunnelEvent("licence_answers_selected", { has_2w_licence: true, same_state: sameState }, { target: String(Date.now()) });
    apply({ twoWheeler: { has: true, sameState }, service: null });
  };

  return (
    <div className="space-y-8">
      <section data-testid="licence-4W" className="space-y-4">
        <Header Icon={CarFront} eyebrow="Question 1" title="Do you have a car licence?" />
        <p className="lane-body max-w-2xl">Pick the one that fits. We'll only show the courses and licence help that apply to you.</p>
        <Cards label="4W licence" cols="sm:grid-cols-3" options={OPTIONS} value={status} onPick={chooseLicence} testId={(v) => `licence-4W-${v}`} />
      </section>

      {status === "none" && (
        <section data-testid="two-wheeler-question" className="space-y-4">
          <Header Icon={Bike} eyebrow="Question 2" title="Do you have a two-wheeler licence?" />
          <p className="lane-body max-w-2xl">A learner's or driving licence for a bike or scooter both count.</p>
          <Cards
            label="2W licence"
            cols="sm:grid-cols-2"
            value={two.has}
            onPick={chooseTwoWheeler}
            testId={(v) => `two-wheeler-${v ? "yes" : "no"}`}
            options={[
              { value: true, label: "Yes", description: "I have a two-wheeler LL or DL.", Icon: BadgeCheck, tone: "lane-roundel-green" },
              { value: false, label: "No", description: "I don't have either yet.", Icon: FileText, tone: "lane-roundel-lavender" },
            ]}
          />
        </section>
      )}

      {status === "none" && two.has === true && (
        <section data-testid="same-state-question" className="space-y-4">
          <Header Icon={MapPin} eyebrow="Question 3" title="Where was your two-wheeler licence issued?" />
          <Cards
            label="Same state"
            cols="sm:grid-cols-2"
            value={two.sameState}
            onPick={chooseSameState}
            testId={(v) => `same-state-${v ? "yes" : "no"}`}
            options={[
              { value: true, label: HOME_STATE_NAME, description: `Issued by a ${HOME_STATE_NAME} RTO.`, Icon: BadgeCheck, tone: "lane-roundel-green" },
              { value: false, label: "Another state", description: `Issued outside ${HOME_STATE_NAME}.`, Icon: MapPin, tone: "lane-roundel-yellow" },
            ]}
          />
        </section>
      )}

      {status === "none" && form.service === SERVICES.CLASSES_AND_RTO && step === "ready" && (
        <div className="lane-note" data-testid="no-licence-note">
          <p className="font-extrabold text-lane-ink">Your learner's licence comes first</p>
          <p className="mt-1">
            The RTO needs a learner's licence before you can drive on the road. We'll get yours made, then schedule your lessons. Paperwork is on us.
          </p>
        </div>
      )}

      {step === "callback" && (
        <SalesCallbackCard key={callbackReason} reason={callbackReason} answers={callbackAnswersFor(form)} phone={form.customer?.phone} />
      )}
    </div>
  );
}

function Header({ Icon, eyebrow, title }) {
  return (
    <div className="flex items-start gap-3">
      <span className="lane-roundel lane-roundel-lime">
        <Icon className="h-5 w-5" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <p className="lane-eyebrow">{eyebrow}</p>
        <h2 className="lane-h2 mt-1">{title}</h2>
      </div>
    </div>
  );
}

// On a phone the options sit side by side as square tiles (two or three across); from sm up they are the wide cards.
const PHONE_COLS = { 2: "grid-cols-2", 3: "grid-cols-3" };

/** A row of option cards, the same pattern as the first question. */
function Cards({ label, cols, options, value, onPick, testId }) {
  return (
    <div className={`grid gap-2.5 sm:gap-3 ${PHONE_COLS[options.length] || "grid-cols-1"} ${cols}`} role="radiogroup" aria-label={label}>
      {options.map((o) => {
        const active = value === o.value;
        const Icon = o.Icon;
        return (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={active}
            data-testid={testId(o.value)}
            onClick={() => onPick(o.value)}
            className={`lane-option relative flex flex-col max-sm:aspect-square max-sm:items-center max-sm:justify-center max-sm:!p-2 max-sm:text-center ${active ? "lane-option-active" : ""}`}
          >
            <div className="flex w-full items-start justify-between gap-2 max-sm:justify-center">
              <span className={`lane-roundel max-sm:!h-9 max-sm:!w-9 ${o.tone}`}>
                <Icon className="h-5 w-5" aria-hidden="true" />
              </span>
              <span
                className={`grid h-6 w-6 place-items-center rounded-full border-[1.5px] border-lane-ink text-white transition max-sm:absolute max-sm:right-1.5 max-sm:top-1.5 max-sm:h-5 max-sm:w-5 ${
                  active ? "bg-lane-green" : "bg-white text-transparent"
                }`}
                aria-hidden="true"
              >
                <Check className="h-3.5 w-3.5" strokeWidth={3} />
              </span>
            </div>
            <p className="mt-3 text-[16px] font-bold leading-[1.35] text-lane-ink max-sm:mt-1.5 max-sm:text-[12px] max-sm:leading-[1.25]">{o.label}</p>
            <p className="lane-meta mt-1 max-sm:sr-only">{o.description}</p>
          </button>
        );
      })}
    </div>
  );
}
