import { BookingError } from "./errors.ts";
import { isUuid } from "./slotHolds.ts";

type Channel = "phone" | "email";
type Env = (name: string) => string | undefined;
// deno-lint-ignore no-explicit-any
type Db = any;

export function contactOtpEnabled(raw: unknown, origin?: string | null, pilotOrigins?: string): boolean {
  if ((raw as { contact_otp_enabled?: unknown } | null)?.contact_otp_enabled === true) return true;
  return originInPilot(origin, pilotOrigins);
}

export function originInPilot(origin?: string | null, pilotOrigins?: string): boolean {
  if (!origin || origin === "null") return false;
  return (pilotOrigins ?? "").split(",").some(value => {
    try { return new URL(value.trim()).origin === origin; } catch { return false; }
  });
}

export function contactOtpLifetime(channel: Channel, env: Env): number {
  const seconds = Number(env(channel === "phone" ? "FUNNEL_PHONE_OTP_TTL_SECONDS" : "FUNNEL_EMAIL_OTP_TTL_SECONDS"));
  return Number.isInteger(seconds) && seconds >= 60 && seconds <= 600 ? seconds : 300;
}

export function normalizeOtpContact(channel: Channel, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 254) return null;
  if (channel === "email") {
    const email = raw.trim().toLowerCase();
    return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ? email : null;
  }
  const digits = raw.replace(/[\s()+-]/g, "");
  const phone = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(phone) ? phone : null;
}

function secret(env: Env): string {
  const key = env("FUNNEL_OTP_HMAC_SECRET");
  if (!key || key.length < 32) throw new BookingError(503, "otp_unavailable", "Contact verification is temporarily unavailable. Please try again shortly.");
  return key;
}

async function digest(key: string, ...parts: string[]): Promise<string> {
  const enc = new TextEncoder();
  const hmac = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", hmac, enc.encode(JSON.stringify(parts)));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function generateCode(): string {
  const buffer = new Uint32Array(1);
  do { crypto.getRandomValues(buffer); } while (buffer[0] >= 4_294_000_000);
  return String(buffer[0] % 1_000_000).padStart(6, "0");
}

export async function assertVerifiedFunnelContact(client: Db, env: Env, session: unknown, channel: Channel, raw: unknown) {
  const destination = normalizeOtpContact(channel, raw);
  const required = () => new BookingError(409, channel === "phone" ? "phone_otp_required" : "email_otp_required",
    channel === "phone" ? "Verify your mobile number to continue." : "Verify your email before paying.");
  if (!isUuid(session) || !destination) throw required();
  const hash = await digest(secret(env), channel, destination);
  const { data, error } = await client.from("funnel_contact_otp").select("channel,destination_hash,verified_until").eq("session_id",session);
  if (error) throw error;
  if (!(data ?? []).some((row: { channel: string; destination_hash: string; verified_until: string | null }) =>
    row.channel === channel && row.destination_hash === hash && !!row.verified_until && Date.parse(row.verified_until) > Date.now())) throw required();
}

export async function assertVerifiedFunnelContacts(client: Db, env: Env, session: unknown, phone: unknown, email: unknown) {
  await assertVerifiedFunnelContact(client, env, session, "phone", phone);
  await assertVerifiedFunnelContact(client, env, session, "email", email);
}

/** Some SMTP clients close synchronously; cleanup must never mask the send result. */
export async function sendAndCloseOtpMail<T>(client: { send: (message: T) => unknown; close: () => unknown }, message: T): Promise<void> {
  try {
    await client.send(message);
  } finally {
    try { await client.close(); } catch { /* delivery was already decided */ }
  }
}

/** Report only a coarse failure category, never a provider response, address or code. */
export function otpDeliveryFailureKind(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/not configured|missing credential/i.test(message)) return "configuration";
  if (/\b(530|534|535)\b|authentication|credentials/i.test(message)) return "authentication";
  if (/timed out|timeout|connection|unreachable|certificate|tls|dns/i.test(message)) return "connection";
  if (/\b(450|451|452|550|551|552|553|554)\b|rejected/i.test(message)) return "provider_rejected";
  return "delivery_failed";
}

export async function handleFunnelContactOtp(body: Record<string,unknown>, deps: {
  client: Db;
  env: Env;
  ip: string;
  send: (channel: Channel, destination: string, code: string, challengeId: string) => Promise<void>;
}) {
  const { client, env } = deps;
  const channel = body.channel;
  const sessionId = body.client_session_id;
  if ((channel !== "phone" && channel !== "email") || !isUuid(sessionId)) {
    throw new BookingError(422, "validation_error", "Enter valid contact details and try again.");
  }
  const destination = normalizeOtpContact(channel, body.destination);
  if (!destination) throw new BookingError(422, "validation_error", "Enter valid contact details and try again.");
  const key = secret(env);
  const destinationHash = await digest(key, channel, destination);
  if (channel === "email" && body.action === "send") {
    const { data, error } = await client.from("funnel_contact_otp").select("channel,verified_until").eq("session_id", sessionId);
    if (error) throw error;
    if (!(data ?? []).some((row: { channel: string; verified_until: string | null }) =>
      row.channel === "phone" && row.verified_until && Date.parse(row.verified_until) > Date.now())) {
      throw new BookingError(409, "phone_otp_required", "Verify your mobile number before requesting an email code.");
    }
  }
  if (body.action === "send") {
    const challengeId = crypto.randomUUID();
    const code = generateCode();
    const codeHash = await digest(key, "otp", sessionId, channel, destinationHash, challengeId, code);
    const expiresIn = contactOtpLifetime(channel, env);
    const { data, error } = await client.rpc("issue_funnel_contact_otp_with_ttl", {
      p_session: sessionId, p_channel: channel, p_destination_hash: destinationHash,
      p_challenge: challengeId, p_code_hash: codeHash, p_ip_hash: await digest(key,"ip",deps.ip),
      p_lifetime_seconds: expiresIn,
    });
    if (error) throw error;
    if (data !== true) throw new BookingError(429, "otp_rate_limited", "Too many code requests. Wait a minute before trying again.");
    try {
      await deps.send(channel, destination, code, challengeId);
    } catch (error) {
      console.warn("funnel-contact-otp: delivery failed", { channel, kind: otpDeliveryFailureKind(error) });
      // A failed delivery cannot be verified; keep its cooldown and rate limits.
      await client.from("funnel_contact_otp").update({code_hash:null}).eq("challenge_id",challengeId);
      throw new BookingError(502, "otp_delivery_failed", "We couldn’t send your code. Please try again in a minute.");
    }
    return { sent: true, challengeId, resendAfter: 60, expiresIn };
  }
  if (body.action === "verify" && isUuid(body.challengeId) && typeof body.code === "string" && /^\d{6}$/.test(body.code)) {
    const { data, error } = await client.rpc("verify_funnel_contact_otp", {
      p_session: sessionId, p_channel: channel, p_destination_hash: destinationHash, p_challenge: body.challengeId,
      p_code_hash: await digest(key,"otp",sessionId,channel,destinationHash,body.challengeId,body.code),
    });
    if (error) throw error;
    if (data !== true) throw new BookingError(422, "otp_invalid", "That code is incorrect or expired. Try again, or request a new code.");
    return { verified: true };
  }
  throw new BookingError(422, "validation_error", "Enter the six-digit verification code.");
}
