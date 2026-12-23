import { useEffect, useRef, useState } from "react";
import { Loader2, Mail, MessageCircle } from "lucide-react";
import { requestFunnelContactCode, verifyFunnelContactCode } from "../../services/bookingApi";

export default function FunnelOtpStep({ id, channel, destination, onVerified, onEdit }) {
  const phone = channel === "phone";
  const medium = phone ? "WhatsApp" : "email";
  const shown = phone ? `+91 ${destination.slice(0, 5)} ${destination.slice(5)}` : destination;
  const Icon = phone ? MessageCircle : Mail;
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState(null);
  const [expiresIn, setExpiresIn] = useState(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(null);
  const active = useRef(false);
  const codeRef = useRef(null);
  const sendRef = useRef(null);
  const seconds = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => { sendRef.current?.focus(); }, []);
  useEffect(() => { if (challenge) codeRef.current?.focus(); }, [challenge]);
  useEffect(() => {
    if (!resendAt) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resendAt]);

  async function send() {
    if (active.current || seconds > 0) return;
    active.current = true;
    setBusy("send");
    setError("");
    try {
      const result = await requestFunnelContactCode(channel, destination);
      if (!result?.challengeId) throw new Error("We couldn’t send your verification code.");
      const time = Date.now();
      setNow(time);
      setResendAt(time + (result.resendAfter || 60) * 1000);
      setChallenge(result.challengeId);
      setExpiresIn(Number.isFinite(result.expiresIn) ? Math.floor(result.expiresIn / 60) : null);
      setCode("");
    } catch (error) {
      setError(error?.message || "We couldn’t send your code. Please try again.");
      if (["otp_rate_limited", "otp_delivery_failed"].includes(error?.code)) {
        const time = Date.now(); setNow(time); setResendAt(time + 60000);
      }
    } finally {
      active.current = false;
      setBusy(null);
    }
  }

  async function verify() {
    if (active.current || !challenge || code.length !== 6) return;
    active.current = true;
    setBusy("verify");
    setError("");
    try {
      const result = await verifyFunnelContactCode(channel, destination, challenge, code);
      if (result?.verified !== true) throw new Error("Couldn’t verify that code. Please try again.");
      onVerified();
    } catch (error) {
      setError(error?.message || "Couldn’t verify that code. Please try again.");
      codeRef.current?.select();
    } finally {
      active.current = false;
      setBusy(null);
    }
  }

  return (
    <section className="mt-3 space-y-3" aria-labelledby={`${id}-otp-title`}>
      <div className="rounded-2xl border border-lane-hairline bg-lane-inset p-3">
        <p id={`${id}-otp-title`} className="flex items-center gap-2 text-sm font-bold text-lane-ink"><Icon className="h-4 w-4" aria-hidden="true" /> {phone ? "Verify mobile number" : "Verify email address"}</p>
        <p className="mt-1 break-words text-sm text-lane-ink">{shown}</p>
        <button type="button" disabled={Boolean(busy)} className="mt-2 text-sm font-semibold underline underline-offset-4" onClick={onEdit}>{phone ? "Edit mobile number" : "Edit email address"}</button>
      </div>
      {challenge ? (
        <>
          <p className="lane-meta" role="status">Code sent via {medium}.{expiresIn ? ` It expires in ${expiresIn} minute${expiresIn === 1 ? "" : "s"}.` : ""}</p>
          <label className="block text-sm font-bold text-lane-ink" htmlFor={`${id}-code`}>Six-digit code</label>
          <input ref={codeRef} id={`${id}-code`} value={code} inputMode="numeric" autoComplete="one-time-code" type="text" maxLength={6} disabled={Boolean(busy)}
            aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-otp-error` : undefined}
            onChange={event => { setCode(event.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); }}
            onPaste={event => { event.preventDefault(); setCode(event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6)); setError(""); }}
            onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void verify(); } }}
            className="lane-input text-center font-mono text-2xl tracking-[0.38em]" placeholder="000000" />
        </>
      ) : <p className="lane-meta">We’ll send a six-digit code to this {phone ? "number on WhatsApp" : "email address"}.</p>}
      <div className="sticky bottom-0 z-20 -mx-3 -mb-3 space-y-3 border-t border-lane-hairline bg-white px-3 pb-3 pt-2 sm:-mx-6 sm:-mb-6 sm:px-6 sm:pb-5">
        {error && <p id={`${id}-otp-error`} className="lane-note-error" role="alert">{error}</p>}
        {challenge && (
          <button type="button" disabled={Boolean(busy) || code.length !== 6} onClick={verify} className="lane-btn-primary lane-btn-block">
            {busy === "verify" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{busy === "verify" ? "Verifying…" : "Verify code"}
          </button>
        )}
        <button ref={sendRef} type="button" onClick={send} disabled={Boolean(busy) || seconds > 0} className={challenge ? "lane-btn-secondary lane-btn-block" : "lane-btn-primary lane-btn-block"}>
          {busy === "send" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {busy === "send" ? "Sending…" : seconds > 0 ? `Resend in ${seconds}s` : challenge ? "Resend code" : phone ? "Get OTP" : "Send email code"}
        </button>
      </div>
    </section>
  );
}
