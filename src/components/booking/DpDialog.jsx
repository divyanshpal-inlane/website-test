import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CalendarClock, Loader2, X } from "lucide-react";
import MiniCalendar from "./MiniCalendar";
import { DP_EARLIEST_START_DAYS, earliestStartISO } from "../../config/journey";
import { DAYS_SHORT, TIME_SLOTS, TIME_SLOT_SHORT_LABELS, slotKey } from "../../utils/priorityHoldPreferences";
import { checkLocationServiceability, formatINR, getDpConfig, isLeadRequired, saveDpPreferences } from "../../services/bookingApi";
import { useBooking } from "../../context/BookingContext";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import {
  emptyDpPreferences,
  savePreferencesForOffer,
  todayISO,
  toDpPayload,
  validateDpPreferences,
} from "../../utils/dpPreferences";

/**
 * The down-payment popup. It opens only when the server reports a genuine instructor shortage and sends
 * `offer = { shortageId, reason, amount, message }`; the message is the server's reason-specific text.
 *
 *   intro -> preferences -> (final page: /book/down-payment)
 *
 * The popup only collects the preferences. The payment is NOT taken here: once they are saved the customer goes to the
 * final Review & Pay page, which shows the breakdown, the refund / adjustment terms and takes the payment there.
 */
export default function DpDialog({ offer, courseId, courseName, locality, hasDl, licenceType, service, licenceServiceCode, licenceFirst = false, skipPreferences = false, twoWheelerLicenseState, onClose }) {
  const open = Boolean(offer);
  const titleId = useId();
  const descId = useId();
  const busyRef = useRef(false);
  const { form, setForm } = useBooking();
  const navigate = useNavigate();

  const [step, setStep] = useState("intro");
  const [licenceDeposit, setLicenceDeposit] = useState(null);
  const [prefs, setPrefs] = useState(emptyDpPreferences);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const setBusyBoth = (v) => {
    busyRef.current = v;
    setBusy(v);
  };

  const shortageId = offer?.shortageId;
  const deposit = licenceFirst ? licenceDeposit : offer?.amount;
  useEffect(() => {
    if (!shortageId || !licenceFirst) return;
    let active = true;
    getDpConfig().then((config) => { if (active) setLicenceDeposit(config?.noLicenceAmount ?? null); });
    return () => { active = false; setLicenceDeposit(null); };
  }, [shortageId, licenceFirst]);
  useEffect(() => {
    if (!shortageId) return;
    setStep("intro");
    setPrefs(emptyDpPreferences());
    setError("");
    setBusyBoth(false);
    void trackFunnelEvent("priority_hold_offer_viewed", { reason: offer.reason, ...(licenceFirst || deposit == null ? {} : { amount: deposit }) }, { target: `${shortageId}` });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shortageId]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const close = () => {
    if (busyRef.current) return;
    onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const update = (patch) => {
    setError("");
    setPrefs((p) => ({ ...p, ...patch }));
  };
const selected = new Set(prefs.selection);
const toggleCell = (day, band) => {
  const key = slotKey(day, band);
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  update({ selection: [...next] });
};

  // "RTO + Class" asks for NO class scheduling (the learner's licence is made first, classes are arranged afterwards),
  // so the request is saved with flexible, empty preferences and the customer goes straight to the final page.
  const NO_SCHEDULE_PREFS = {
    startDate: todayISO(),
    flexible: true,
    selection: [],
    transmission: "either",
    hasCar: null,
    notes: "RTO + Class: classes are scheduled after the learner's licence is ready.",
  };

  async function savePreferences() {
    if (busyRef.current) return;
    const problem = validateDpPreferences(prefs);
    if (problem) {
      setError(problem);
      return;
    }
    await persist(prefs);
  }

  async function persist(toSave) {
    if (busyRef.current) return;
    setError("");
    setBusyBoth(true);
    try {
      const savedOffer = await savePreferencesForOffer(offer, form, {
        courseId,
        preferences: toDpPayload(toSave),
        locality,
        licenceType,
        service,
        licence: { hasFourWheelerDl: typeof hasDl === "boolean" ? hasDl : null, twoWheelerLicenseState: twoWheelerLicenseState ?? null, serviceCode: licenceServiceCode ?? null },
      }, { save: saveDpPreferences, checkLocation: checkLocationServiceability });
      void trackFunnelEvent("slot_preferences_form_viewed", { saved: true }, { target: `${savedOffer.shortageId}|saved` });
      // On to the final page: the payment is taken there, with the full breakdown.
      setForm({
        dpShortageId: savedOffer.shortageId,
        ...(savedOffer !== offer ? { dpOffer: savedOffer } : {}),
      });
      onClose();
      navigate("/book/down-payment");
    } catch (e) {
      setError(
        isLeadRequired(e)
          ? "We don't have your details yet. Please go back to the first page, enter your name and mobile number, and try again."
          : e?.message || "We couldn't save your preferences. Please try again.",
      );
    } finally {
      setBusyBoth(false);
    }
  }

  if (!open) return null;
  const money = deposit == null ? null : formatINR(deposit);
  // The down payment preferences start 10 days out (the same as the slot-booking calendar window, but its own setting).
  const minDate = earliestStartISO(new Date(), DP_EARLIEST_START_DAYS);
  const btn = "lane-btn-primary";
  const ghost = "inline-flex items-center justify-center rounded-full px-5 py-2.5 text-[14px] font-semibold text-lane-slate transition hover:bg-lane-inset disabled:opacity-50";
  const field = "w-full rounded-[14px] border-[1.5px] border-lane-hairline bg-white px-3 py-2 text-[14px] text-lane-ink outline-none focus:border-lane-green";

  return (
    <>
      <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center">
        <div className="absolute inset-0 bg-black/50" aria-hidden="true" onClick={close} />
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descId}
          className="relative flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-[28px] border-[1.5px] border-lane-ink bg-white shadow-xl sm:max-w-lg sm:rounded-[28px]"
        >
          <div className="flex items-start justify-between gap-3 border-b border-lane-hairline p-5">
            <div className="flex items-start gap-3">
              <span className="lane-roundel lane-roundel-lime h-10 w-10 border-[1.5px] border-lane-ink" aria-hidden="true">
                <CalendarClock className="h-5 w-5" />
              </span>
              <h2 id={titleId} className="lane-h2">
                {step === "intro" && "Reserve your place"}
                {step === "preferences" && "When would you like to learn?"}
              </h2>
            </div>
            <button type="button" onClick={close} disabled={busy} aria-label="Close" className="grid h-11 w-11 shrink-0 place-items-center rounded-full border-[1.5px] border-lane-ink bg-white text-lane-ink transition hover:bg-lane-lime/40 disabled:opacity-40">
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          <div id={descId} className="overflow-y-auto p-5 text-[14px] leading-[1.35] text-lane-slate">
            {step === "intro" && (
              <div className="space-y-3">
                <p data-testid="dp-message" className="text-[15px] font-bold leading-[1.35] text-lane-ink">
                  We're adding instructors in your area. {money ? `Reserve with ${money} to be first in line` : "Review the deposit before confirming your reservation"} for {courseName ? `the ${courseName}` : "your course"}.
                </p>
                <ul className="space-y-2" data-testid="dp-refund-note">
                  <li className="flex gap-2"><span aria-hidden="true">✓</span><span>Adjusted against your course fee when your instructor is assigned.</span></li>
                  <li className="flex gap-2"><span aria-hidden="true">✓</span><span>Refunded in full if we can't assign one.</span></li>
                </ul>
              </div>
            )}

            {step === "preferences" && (
              <div className="space-y-4">
                <div>
                  <p className="mb-1.5 font-medium text-gray-900">Preferred start date</p>
                  <MiniCalendar value={prefs.startDate} minDate={minDate} disabled={busy} onChange={(iso) => update({ startDate: iso })} />
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <p className="font-medium text-gray-900">When are you free?</p>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-gray-700">
                      <input type="checkbox" className="h-4 w-4 accent-[#00ce84]" checked={prefs.flexible} onChange={(e) => update({ flexible: e.target.checked })} data-testid="dp-flexible" />
                      I'm free any time
                    </label>
                  </div>
                  <div className={`rounded-[14px] border border-lane-hairline p-2 transition-opacity ${prefs.flexible ? "opacity-50" : ""}`} data-testid="dp-grid">
                    <div className="grid grid-cols-[64px_repeat(7,minmax(0,1fr))] items-center gap-1">
                      <span />
                      {DAYS_SHORT.map((d) => (
                        <span key={d} className="text-center text-[11px] font-medium text-gray-600">{d}</span>
                      ))}
                      {TIME_SLOTS.map((band) => (
                        <div key={band} className="contents">
                          <span className="pr-1 text-right text-[11px] leading-tight text-gray-700">{TIME_SLOT_SHORT_LABELS[band]}</span>
                          {DAYS_SHORT.map((d, day) => {
                            const on = prefs.flexible || selected.has(slotKey(day, band));
                            return (
                              <button
                                key={`${day}-${band}`}
                                type="button"
                                aria-pressed={on}
                                aria-label={`${d}, ${TIME_SLOT_SHORT_LABELS[band]}`}
                                data-testid={`dp-cell-${day}-${band}`}
                                disabled={busy || prefs.flexible}
                                onClick={() => toggleCell(day, band)}
                                className={`h-7 rounded-[6px] border-[1.5px] text-[11px] font-bold ${on ? "border-lane-ink bg-lane-green text-white" : "border-lane-hairline bg-white text-lane-ink hover:border-lane-ink"}`}
                              >
                                {on ? "✓" : ""}
                              </button>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                  <p className="mt-1.5 text-xs text-gray-500" data-testid="dp-count">
                    {prefs.flexible
                      ? "Any day, any time works for you."
                      : prefs.selection.length === 0
                        ? "Tick the times that suit you"
                        : `${prefs.selection.length} ${prefs.selection.length === 1 ? "time" : "times"} selected`}
                  </p>
                </div>

                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-gray-700">Anything we should know? (optional)</span>
                  <textarea rows={2} maxLength={300} value={prefs.notes} onChange={(e) => update({ notes: e.target.value })} placeholder="E.g. I'm a nervous driver, or weekends only" className={field} />
                </label>
              </div>
            )}


            {error ? <p role="alert" className="lane-note-error mt-4">{error}</p> : null}
          </div>

          <div className="flex flex-col-reverse gap-2 border-t border-lane-hairline p-4 sm:flex-row sm:justify-end">
            {step === "intro" && (
              <>
                <button type="button" onClick={close} className={ghost}>Not now</button>
                <button type="button" onClick={() => (skipPreferences ? void persist(NO_SCHEDULE_PREFS) : setStep("preferences"))} disabled={busy} className={btn} data-testid="dp-reserve">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {money ? `Reserve for ${money}` : "Review deposit"}
                </button>
              </>
            )}
            {step === "preferences" && (
              <>
                <button type="button" onClick={() => setStep("intro")} disabled={busy} className={ghost}>Back</button>
                <button type="button" onClick={savePreferences} disabled={busy} className={btn}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {busy ? "Saving…" : "Continue"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
