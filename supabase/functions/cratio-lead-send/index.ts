// Sends the Cratio leads of finished funnel journeys (see _shared/cratioSender.ts). Called every few minutes by pg_cron.
// Not a public endpoint: it needs the shared secret in the `x-cron-secret` header. It does nothing unless
// app_settings.cratio_lead_sync.send.enabled is true, and only for the cases and phone prefixes listed there.
// Every step is printed as one JSON line in the function logs (event: payload / sending / sent / failed / unclear / not_sent).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { serviceClient } from "../_shared/client.ts";
import { hasFunnelRestCredentials } from "../_shared/cratioFunnelRest.ts";
import { sendReadyDrafts } from "../_shared/cratioSender.ts";

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

serve(async (req: Request) => {
  const options = handleOptions(req);
  if (options) return options;
  if (req.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST." } }, 405);
  const expected = Deno.env.get("FUNNEL_CRON_SECRET") ?? "";
  if (!sameSecret(req.headers.get("x-cron-secret") ?? "", expected)) {
    return jsonResponse({ error: { code: "unauthorized", message: "Not allowed." } }, 401);
  }
  try {
    const summary = await sendReadyDrafts({
      client: serviceClient(),
      env: (name) => Deno.env.get(name),
      fetchFn: fetch,
      // the Cratio REST route only when its credentials are configured; otherwise the lead webhook (the route that works today)
      restOnly: hasFunnelRestCredentials((name) => Deno.env.get(name)),
      log: (event, data) => console.log(JSON.stringify({ ev: "cratio-send", event, ...data })),
    });
    console.log(JSON.stringify({ ev: "cratio-send", event: "summary", ...summary }));
    return jsonResponse({ ok: true, ...summary });
  } catch (error) {
    console.error("cratio-lead-send: failed", error instanceof Error ? error.message : error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong." } }, 500);
  }
});
