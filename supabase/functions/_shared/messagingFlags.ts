// The WhatsApp switch for messages the WEBSITE FUNNEL sends (via the hosted `send-message` function, which sends through Heltar):
// app_settings.messaging_flags, changed with SQL (see DB_change.md), no deploy needed.
//
//   funnel_whatsapp                 true (default) / false. false = the funnel sends no WhatsApp at all.
//   funnel_whatsapp_disabled_types  []  (default). Message types to stop while the switch is on, e.g. ["SCHEDULE_PREPARED"].
//
// It controls ONLY the messages sent by the funnel's own functions, through sendFunnelWhatsApp() below. It does not touch the
// hosted `send-message` function, the webapp, the learner app, the LL/DL reminders, payments or any message to a customer who
// did not come through the funnel: those keep working exactly as before whatever this switch says.
//
// Safe defaults: the switch turns messages OFF only on an explicit `false`. A missing row, a missing key or an unreadable
// settings table all mean "send, as before" (fail OPEN), so a database hiccup can never silently stop a customer's message.

export interface MessagingFlags {
  funnelWhatsApp: boolean;
  funnelWhatsAppDisabledTypes: string[];
}

export const DEFAULT_MESSAGING_FLAGS: MessagingFlags = { funnelWhatsApp: true, funnelWhatsAppDisabledTypes: [] };

export function readMessagingFlags(raw: unknown): MessagingFlags {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const types = Array.isArray(v.funnel_whatsapp_disabled_types) ? v.funnel_whatsapp_disabled_types.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim()) : [];
  return { funnelWhatsApp: v.funnel_whatsapp === false ? false : true, funnelWhatsAppDisabledTypes: types };
}

// deno-lint-ignore no-explicit-any
type Db = any;

/** Read the flags. Never throws; on any problem it returns the defaults (messages keep going). */
export async function loadMessagingFlags(client: Db): Promise<MessagingFlags> {
  try {
    const { data, error } = await client.from("app_settings").select("value").eq("key", "messaging_flags").maybeSingle();
    if (error) return { ...DEFAULT_MESSAGING_FLAGS };
    return readMessagingFlags(data?.value);
  } catch (_e) {
    return { ...DEFAULT_MESSAGING_FLAGS };
  }
}

export const isFunnelWhatsAppAllowed = (flags: MessagingFlags, messageType: string): boolean =>
  flags.funnelWhatsApp && !flags.funnelWhatsAppDisabledTypes.includes(messageType);

export interface FunnelWhatsAppResult {
  sent: boolean;
  /** "switched_off" when the switch (or a disabled type) stopped it. */
  reason?: "switched_off";
}

/**
 * Send one WhatsApp through the hosted `send-message` function, if the switch allows it. The request to send-message is exactly
 * what the callers always sent. A send error is thrown to the caller (who handles it fail-soft, as before); a switched-off
 * message returns { sent: false } and is logged so it can be found in the function logs.
 */
export async function sendFunnelWhatsApp(client: Db, message: { messageType: string; body: Record<string, unknown> }): Promise<FunnelWhatsAppResult> {
  const flags = await loadMessagingFlags(client);
  if (!isFunnelWhatsAppAllowed(flags, message.messageType)) {
    console.log("messaging: funnel WhatsApp switched off, not sent", { message_type: message.messageType, learner_id: message.body.learner_id ?? null });
    return { sent: false, reason: "switched_off" };
  }
  const { error } = await client.functions.invoke("send-message", { body: { message_type: message.messageType, ...message.body } });
  if (error) throw error;
  return { sent: true };
}
