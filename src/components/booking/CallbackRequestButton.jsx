import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { X } from "lucide-react";
import { useBooking } from "../../context/BookingContext";
import { captureFunnelEntry, requestSalesCallback } from "../../services/bookingApi";
import { cleanPhone, validateEntry } from "../../utils/entryValidation";
import { getFunnelSessionId } from "../../utils/funnelTracking";
import PhoneInput from "./PhoneInput";

export default function CallbackRequestButton({ origin, reason = "no_preferred_slot", answers, label, icon, testId, className }) {
  const { form, setCustomer, setForm } = useBooking();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState({ name: "", phone: "" });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const trigger = useRef(null);
  const phoneField = useRef(null);
  const nameField = useRef(null);
  // the signed-up number is never editable here (only the name may be corrected)
  const phoneLocked = cleanPhone(form?.customer?.phone || "").length === 10;
  const dialog = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    (phoneLocked ? nameField : phoneField).current?.focus();
    const onKey = (event) => {
      if (event.key === "Escape" && !inFlight.current) {
        setOpen(false);
        trigger.current?.focus();
      }
      if (event.key === "Tab") {
        const controls = [...(dialog.current?.querySelectorAll("button:not(:disabled), input:not(:disabled)") || [])];
        if (!controls.length) return event.preventDefault();
        const first = controls[0];
        const last = controls.at(-1);
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !controls.includes(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !controls.includes(active))) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  async function submit(event) {
    event.preventDefault();
    if (inFlight.current) return;
    const invalid = validateEntry(values);
    setErrors(invalid);
    if (Object.keys(invalid).length) return;
    inFlight.current = true;
    setBusy(true);
    const name = values.name.trim();
    const phone = cleanPhone(values.phone);
    try {
      await captureFunnelEntry({ name, phone, pickup: form }, { rotateOnConflict: true });
      await requestSalesCallback({ reason, answers, origin, bookingContext: origin === "schedule" ? {
        courseId: form.courseId,
        startDate: form.learnerPrefs?.startDate || form.startDate,
      } : null });
      setCustomer({ name, phone });
      setForm({ entrySession: getFunnelSessionId() });
      navigate("/book/callback-thanks", { replace: true, state: { reason: origin === "expert" ? "expert" : reason, name, phone } });
    } catch (error) {
      if (error?.code === "phone_otp_required" || error?.code === "contact_otp_required") {
        setOpen(false);
        setForm({ contactVerifiedSession: null });
        navigate("/book");
        return;
      }
      setErrors({ request: error?.message || "We couldn't request a callback. Please try again." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function close() {
    if (inFlight.current) return;
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <>
      <button ref={trigger} type="button" data-testid={testId} aria-haspopup="dialog" onClick={() => {
        setValues({ name: form?.customer?.name || "", phone: form?.customer?.phone || "" });
        setErrors({});
        setOpen(true);
      }} className={className}>
        {icon} {label}
      </button>
      {open && (
        <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-black/40 p-3 sm:items-center" onClick={close}>
          <form ref={dialog} noValidate role="dialog" aria-modal="true" aria-label="Request a callback" data-testid="callback-request-dialog" onSubmit={submit} onClick={(event) => event.stopPropagation()} className="w-full max-w-sm rounded-[20px] border-[1.5px] border-lane-ink bg-white p-5 shadow-sticker">
            <div className="flex items-start justify-between gap-3">
              <div><h2 className="lane-h3">Request a callback</h2><p className="lane-meta mt-1">Leave your details and we’ll call you back.</p></div>
              <button type="button" aria-label="Close" onClick={close} disabled={busy} className="grid h-11 w-11 place-items-center rounded-full hover:bg-lane-inset"><X className="h-5 w-5" /></button>
            </div>
            <label className="mt-4 block lane-meta">Phone Number
              <PhoneInput ref={phoneField} className="lane-input mt-1" aria-invalid={Boolean(errors.phone)} value={values.phone} onChange={(phone) => setValues({ ...values, phone })} disabled={busy} readOnly={phoneLocked} data-testid="callback-phone" />
              {phoneLocked && <span className="lane-meta block">This is the number you signed up with.</span>}
              {errors.phone && <span role="alert" className="text-red-600">{errors.phone}</span>}
            </label>
            <label className="mt-3 block lane-meta">Name
              <input ref={nameField} type="text" autoComplete="name" className="lane-input mt-1" aria-invalid={Boolean(errors.name)} value={values.name} onChange={(e) => setValues({ ...values, name: e.target.value })} disabled={busy} />
              {errors.name && <span role="alert" className="text-red-600">{errors.name}</span>}
            </label>
            {errors.request && <p role="alert" className="lane-note-error mt-3">{errors.request}</p>}
            <button type="submit" data-testid="callback-request-submit" disabled={busy} className="lane-btn-primary lane-btn-lg lane-btn-block mt-4">{busy ? "Requesting…" : "Call me back"}</button>
          </form>
        </div>
      )}
    </>
  );
}
