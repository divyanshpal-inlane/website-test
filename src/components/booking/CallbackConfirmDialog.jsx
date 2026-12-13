import { useEffect, useId, useRef } from "react";
import { Loader2, PhoneCall } from "lucide-react";
import { formatPhone } from "../../utils/formatPhone";

/**
 * "Do you want our team to call you?" - the confirmation asked before ANY callback request is sent. Nothing is sent until the
 * visitor taps "Call me back"; "Not now", Esc and a tap outside close it without a request.
 *
 * Accessibility: role="dialog" + aria-modal, labelled by its title and described by its text; focus moves to the confirm button
 * on open, Tab stays inside, Esc closes (unless a request is being sent), and focus returns to the button that opened it. The
 * body does not scroll behind it. A failed request stays in the dialog with a retry; the visitor is never left guessing.
 *
 * Props: open, phone (shown so they know which number we will call), busy, error, onConfirm(), onCancel().
 */
export default function CallbackConfirmDialog({ open, phone = "", busy = false, error = "", onConfirm, onCancel }) {
  const titleId = useId();
  const descId = useId();
  const confirmRef = useRef(null);
  const panelRef = useRef(null);
  const openerRef = useRef(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    openerRef.current = document.activeElement;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    confirmRef.current?.focus();
    const onKey = (e) => {
      if (e.key === "Escape" && !busyRef.current) {
        e.stopPropagation();
        cancelRef.current?.();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const items = [...panelRef.current.querySelectorAll("button:not([disabled])")];
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = previous;
      const opener = openerRef.current;
      if (opener && typeof opener.focus === "function") opener.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center" data-testid="callback-confirm">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" onClick={() => !busy && onCancel?.()} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="relative w-full rounded-t-[28px] border-[1.5px] border-lane-ink bg-white p-6 shadow-xl sm:max-w-md sm:rounded-[28px]"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-lane-hairline sm:hidden" aria-hidden="true" />
        <div className="flex items-start gap-3">
          <span className="lane-roundel lane-roundel-green border-[1.5px] border-lane-ink" aria-hidden="true">
            <PhoneCall className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h2 id={titleId} className="lane-h2">Request a callback?</h2>
            <p id={descId} className="lane-body mt-2">
              Please confirm that you would like a call from our team{phone ? <> on <span className="font-extrabold text-lane-ink" data-testid="callback-confirm-phone">{formatPhone(phone)}</span></> : ""}. We will not call you unless you say yes.
            </p>
          </div>
        </div>

        {error ? (
          <p role="alert" className="lane-note-error mt-4" data-testid="callback-confirm-error">{error}</p>
        ) : null}

        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={onCancel} disabled={busy} data-testid="callback-confirm-no" className="lane-btn-secondary lane-btn-block sm:w-auto">
            Not now
          </button>
          <button type="button" ref={confirmRef} onClick={onConfirm} disabled={busy} data-testid="callback-confirm-yes" className="lane-btn-primary lane-btn-block sm:w-auto">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            {error ? "Try again" : "Call me back"}
          </button>
        </div>
      </div>
    </div>
  );
}
