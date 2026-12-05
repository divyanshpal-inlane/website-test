// Sends the funnel visitors who gave their details but did not pay or buy anything to Cratio (webhook), once each.
// Called every few minutes by pg_cron (see DB_change.md). Not a public endpoint: it requires the shared secret in
// the `x-cron-secret` header. OFF until app_settings.funnel_abandon is enabled with a start time.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { serviceClient } from "../_shared/client.ts";
import { processAbandonedLeads } from "../_shared/abandonedLead.ts";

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
    const summary = await processAbandonedLeads({ client: serviceClient(), fetchFn: fetch, env: (n) => Deno.env.get(n) ?? "" });
    return jsonResponse({ ok: true, ...summary });
  } catch (error) {
    console.error("funnel-abandoned-leads: failed", error instanceof Error ? error.message : error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong." } }, 500);
  }
});
