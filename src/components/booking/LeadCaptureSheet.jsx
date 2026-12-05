import { useEffect, useId, useRef, useState } from "react";
import { Lock } from "lucide-react";
import { validateUnlockForm } from "../../utils/leadCaptureValidation";

/**
 * "Unlock course pricing" bottom sheet (Phase 2, gated pricing).
 *
 * Mobile: a bottom sheet. Desktop (sm and up): a centred dialog. The same
 * markup serves both.
 *
 * Contract:
 *   - `onSubmit({ name, phone, email })` returns a promise. Resolve = captured
 *     (the parent closes the sheet). Reject = the sheet stays open, shows the
 *     error, and the customer can retry. Prices are never unlocked here.
 *   - `onDismiss()` runs when the customer closes it WITHOUT a successful
 *     submit (close button, Esc, backdrop). It must not create a lead.
 *
 * Accessibility: role="dialog" + aria-modal, labelled by its heading. Focus
 * moves into the sheet on open and returns to the trigger on close. Tab is
 * trapped inside while open. Esc dismisses. Each field has a visible label and
 * its error is linked with aria-describedby.
 *
 * UI-only restyle: behaviour and accessibility are unchanged.
 */
export default function LeadCaptureSheet({
  open,
  courseName,
  onSubmit,
  onDismiss,
  title = "Unlock course pricing",
  intro = "Enter your details to view course pricing and explore available plans.",
  // The funnel only asks for a name and a phone at sign-up, so the safety-net sheet does the same: no email.
  askEmail = true,
  // Details we already hold are filled in; the customer only fixes what is missing.
  initialValues = null,
}) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef(null);
  const firstFieldRef = useRef(null);
  const returnFocusRef = useRef(null);
  const inFlight = useRef(false);

  const [values, setValues] = useState({ name: initialValues?.name || "", phone: initialValues?.phone || "", email: initialValues?.email || "" });
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Focus management: remember the trigger, move focus in, restore on close.
  useEffect(() => {
    if (!open) return undefined;
    returnFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
    const t = setTimeout(() => firstFieldRef.current?.focus(), 0);
    return () => {
      clearTimeout(t);
      const el = returnFocusRef.current;
      if (el && typeof el.focus === "function") el.focus();
    };
  }, [open]);

  // Body scroll lock while open, so the catalogue behind does not move.
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  // Escape must close the sheet wherever focus happens to be while it is open.
  // A listener on the container would miss a key pressed in the instant before
  // focus moves in, so listen at document level instead.
  const dismissRef = useRef(null);
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (dismissRef.current) dismissRef.current();
        return;
      }
      // Focus that has drifted outside the sheet is pulled back in.
      if (event.key === "Tab" && panelRef.current && !panelRef.current.contains(document.activeElement)) {
        event.preventDefault();
        firstFieldRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // Reset transient state each time the sheet opens.
  useEffect(() => {
    if (open) {
      setErrors({});
      setSubmitError("");
      setSubmitting(false);
      inFlight.current = false;
    }
  }, [open]);

  if (!open) return null;

  const dismiss = () => {
    if (inFlight.current) return; // never abandon a request mid-flight
    if (onDismiss) onDismiss();
  };

  dismissRef.current = dismiss;

  // Tab stays inside the panel (wraps from the last control to the first).
  const handleKeyDown = (event) => {
    if (event.key !== "Tab" || !panelRef.current) return;
    const focusable = panelRef.current.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const setField = (key) => (e) => {
    const next = e.target.value;
    setValues((prev) => ({ ...prev, [key]: next }));
    if (errors[key]) setErrors((prev) => ({ ...prev, [key]: undefined }));
    if (submitError) setSubmitError("");
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    // Single-flight: a double click or Enter-repeat cannot send a second request.
    if (inFlight.current) return;

    const found = validateUnlockForm(values);
    if (!askEmail) delete found.email;
    setErrors(found);
    if (Object.keys(found).length > 0) {
      const firstInvalid = panelRef.current?.querySelector('[aria-invalid="true"]');
      firstInvalid?.focus();
      return;
    }

    inFlight.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      await onSubmit({
        name: values.name.trim(),
        phone: values.phone.trim(),
        email: values.email.trim(),
      });
      // Success: the parent closes the sheet. Leave the in-flight guard set so
      // a late double-submit can never reach the server.
    } catch (error) {
      inFlight.current = false;
      setSubmitting(false);
      setSubmitError(
        (error && error.message) || "We couldn't unlock pricing. Please check your details and try again.",
      );
    }
  };

  const fieldClass = (key) =>
    `lane-input mt-1 ${errors[key] ? "lane-input-error" : ""}`;

  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center" onKeyDown={handleKeyDown}>
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        onClick={dismiss}
        className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="relative max-h-[90vh] w-full overflow-y-auto rounded-t-[28px] border-[1.5px] border-lane-ink bg-white p-6 shadow-xl sm:max-w-md sm:rounded-[28px]"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-lane-hairline" aria-hidden="true" />

        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="lane-roundel lane-roundel-lime border-[1.5px] border-lane-ink">
              <Lock className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="lane-h2">
                {title}
              </h2>
              <p id={descId} className="lane-meta mt-1">
                {intro}
                {courseName ? <span className="block text-lane-ink">{courseName}</span> : null}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Close"
            disabled={submitting}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full border-[1.5px] border-lane-ink bg-white text-lane-ink transition hover:bg-lane-lime/40 disabled:opacity-40"
          >
            <span aria-hidden="true" className="block text-lg leading-none">
              ×
            </span>
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div>
            <label htmlFor={`${titleId}-name`} className="block text-[13px] font-bold text-lane-ink">
              Full name
            </label>
            <input
              ref={firstFieldRef}
              id={`${titleId}-name`}
              name="name"
              type="text"
              autoComplete="name"
              placeholder="First and last name"
              value={values.name}
              onChange={setField("name")}
              disabled={submitting}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? `${titleId}-name-err` : undefined}
              className={fieldClass("name")}
            />
            {errors.name && (
              <p id={`${titleId}-name-err`} className="mt-1 text-[13px] text-red-600">
                {errors.name}
              </p>
            )}
          </div>

          <div>
            <label htmlFor={`${titleId}-phone`} className="block text-[13px] font-bold text-lane-ink">
              Mobile number
            </label>
            <input
              id={`${titleId}-phone`}
              name="phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel-national"
              placeholder="10-digit mobile"
              value={values.phone}
              onChange={setField("phone")}
              disabled={submitting}
              aria-invalid={Boolean(errors.phone)}
              aria-describedby={errors.phone ? `${titleId}-phone-err` : undefined}
              className={fieldClass("phone")}
            />
            {errors.phone && (
              <p id={`${titleId}-phone-err`} className="mt-1 text-[13px] text-red-600">
                {errors.phone}
              </p>
            )}
          </div>

          {askEmail && (
          <div>
            <label htmlFor={`${titleId}-email`} className="block text-[13px] font-bold text-lane-ink">
              Email address
            </label>
            <input
              id={`${titleId}-email`}
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={values.email}
              onChange={setField("email")}
              disabled={submitting}
              aria-invalid={Boolean(errors.email)}
              aria-describedby={errors.email ? `${titleId}-email-err` : undefined}
              className={fieldClass("email")}
            />
            {errors.email && (
              <p id={`${titleId}-email-err`} className="mt-1 text-[13px] text-red-600">
                {errors.email}
              </p>
            )}
          </div>
          )}

          {submitError && (
            <p role="alert" className="lane-note-error">
              {submitError}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="lane-btn-primary lane-btn-lg lane-btn-block"
          >
            {submitting ? "Unlocking prices…" : "Continue"}
          </button>
          <p className="lane-meta text-center text-[12px]">
            Your details are used to share plan and pricing information with you.
          </p>
        </form>
      </div>
    </div>
  );
}