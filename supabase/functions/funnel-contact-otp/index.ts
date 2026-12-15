import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";
import { serviceClient } from "../_shared/client.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { BookingError, errorResponse } from "../_shared/errors.ts";
import { extractClientIp } from "../_shared/funnelEvents.ts";
import { contactOtpEnabled, contactOtpLifetime, handleFunnelContactOtp, sendAndCloseOtpMail } from "../_shared/funnelContactOtp.ts";

const env = (key: string) => Deno.env.get(key);

async function deliver(channel: "phone" | "email", destination: string, code: string, challengeId: string) {
  if (channel === "phone") {
    const key = env("HELTAR_API_KEY");
    const templateName = env("FUNNEL_HELTAR_OTP_TEMPLATE");
    const templateContent = env("FUNNEL_HELTAR_OTP_TEMPLATE_CONTENT");
    if (!key || !templateName || !templateContent) throw new Error("WhatsApp verification is not configured");
    const response = await fetch("https://api.heltar.com/v1/messages/send", {
      method: "POST", signal: AbortSignal.timeout(8000), redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ messages: [{
        clientWaNumber: `91${destination}`, templateName, templateContent, templateHeader: "",
        languageCode: env("FUNNEL_HELTAR_OTP_LANGUAGE") || "en",
        variables: [
          { type: "body", parameters: [{ type: "text", text: code }] },
          ...(env("FUNNEL_HELTAR_OTP_COPY_CODE") === "true"
            ? [{ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] }] : []),
        ],
        messageType: "template", refId: `funnel-contact-${challengeId}`,
      }] }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.success === false || data?.error) throw new Error("WhatsApp provider rejected the code");
    return;
  }

  const username = env("SMTP_USERNAME"), password = env("SMTP_PASSWORD");
  const from = env("SMTP_FROM") || username;
  const port = Number(env("SMTP_PORT") ?? "465");
  if (!username || !password || !from || !Number.isInteger(port) || port < 1 || port > 65535 || env("SMTP_TLS") === "false") {
    throw new Error("SMTP verification is not configured for TLS");
  }
  const client = new SMTPClient({ connection: {
    hostname: env("SMTP_HOST") ?? "smtp.gmail.com", port, tls: true,
    auth: { username, password },
  } });
  const minutes = Math.floor(contactOtpLifetime("email", env) / 60);
  const expiry = `It expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  await sendAndCloseOtpMail(client, { from, to: destination, subject: "Your Lane verification code",
    content: `Your Lane verification code is ${code}. ${expiry} If you didn’t request it, you can ignore this email.`,
    html: `<main style="max-width:480px;margin:auto;padding:24px;font-family:Arial,sans-serif;color:#191919"><p>LANE · BOOKING VERIFICATION</p><h1>Verify your email</h1><p>Enter this code in the Lane booking window:</p><p style="font-size:32px;font-weight:bold;letter-spacing:6px">${code}</p><p>${expiry} If you didn’t request a code, you can ignore this email.</p></main>`,
  });
}

serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;
  if (req.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST." } }, 405);
  try {
    const text = await req.text();
    if (text.length > 2048) throw new BookingError(422, "validation_error", "Invalid verification request.");
    const body = JSON.parse(text);
    if (!body || Array.isArray(body) || typeof body !== "object") throw new BookingError(422, "validation_error", "Invalid verification request.");
    const client = serviceClient();
    const { data, error } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
    if (error) throw error;
    if (!contactOtpEnabled(data?.value, req.headers.get("origin"), env("FUNNEL_CONTACT_OTP_PILOT_ORIGINS"))) throw new BookingError(403, "otp_disabled", "Contact verification is not enabled.");
    return jsonResponse(await handleFunnelContactOtp(body, { client, env, ip: extractClientIp(req) ?? "unknown", send: deliver }));
  } catch (error) {
    if (error instanceof SyntaxError) return jsonResponse({ error: { code: "validation_error", message: "Invalid verification request." } }, 422);
    return errorResponse(error);
  }
});
