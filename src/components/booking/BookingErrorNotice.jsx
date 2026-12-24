import { AlertCircle, RotateCcw } from "lucide-react";
import { guideForError, errorTitle } from "../../services/bookingErrorGuide";

// Friendly, structured error box for the booking flow. Instead of a bare
// "Something went wrong" it renders three parts drawn from the error guide:
//
//   title  — a short headline for the failure
//   reason — plain-language cause (the "why did this happen")
//   action — exactly what to do next (the "what should I do")
//
// If the error has no recognised code (network blips, unexpected server
// errors) the guide falls back to a generic recovery blurb and the original
// message is still shown underneath so nothing is hidden. A plain string is
// treated as the whole message.
//
// <BookingErrorNotice error={payError} onRetry={refetch} />
// <BookingErrorNotice error={formError} />
//
// UI-only restyle.

const FALLBACK_TITLE = "Something went wrong";
const FALLBACK_REASON =
  "We hit a problem while handling your request. This can happen when a "
  + "network request fails or the booking service is briefly unavailable.";
const FALLBACK_ACTION =
  "Please try again in a moment. If it keeps happening, contact support and "
  + "mention this error message so we can chase it down for you.";

function Shell({ className, title, reason, action, rawMessage, onRetry, children }) {
  return (
    <div
      role="alert"
      className={`rounded-[16px] border border-red-200 bg-red-50 p-4 ${className}`}
    >
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-red-100 text-red-600">
          <AlertCircle className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold text-lane-ink">{title}</p>
          <p className="mt-1 text-[13px] leading-[1.35] text-lane-slate">{reason}</p>
          <p className="mt-2 text-[13px] font-semibold leading-[1.35] text-lane-ink">{action}</p>

          {rawMessage && (
            <p className="mt-2 rounded-[10px] bg-red-100/70 px-2.5 py-1.5 text-[12px] text-red-800">
              {rawMessage}
            </p>
          )}

          {children ? <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div> : null}

          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-3 inline-flex items-center gap-1.5 rounded-full border-[1.5px] border-lane-ink bg-white px-3.5 py-2 text-[12px] font-bold text-lane-ink shadow-sticker-sm transition hover:bg-lane-lime/40 active:translate-y-[1px] active:shadow-none"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function BookingErrorNotice({ error, onRetry, className = "", children = null }) {
  if (!error) return null;

  const rawMessage = typeof error === "string" ? error : error?.message;

  if (typeof error === "string") {
    // Plain string — no code to look up. Render it as the reason with the
    // generic recovery header.
    return (
      <Shell
        className={className}
        title={FALLBACK_TITLE}
        reason={rawMessage || FALLBACK_REASON}
        action={FALLBACK_ACTION}
        onRetry={onRetry}
      />
    );
  }

  const guide = guideForError(error);
  const title = errorTitle(error) || FALLBACK_TITLE;
  const reason = guide?.reason || error?.message || FALLBACK_REASON;
  const action = error?.action || guide?.action || FALLBACK_ACTION;
  // A message we have a guide for already says it (title, why, what to do): the server sentence would only repeat it.
  const showRaw = Boolean(!guide && error?.message && error?.message !== reason);

  return (
    <Shell
      className={className}
      title={title}
      reason={reason}
      action={action}
      rawMessage={showRaw ? error.message : null}
      onRetry={onRetry}
    >
      {children}
    </Shell>
  );
}