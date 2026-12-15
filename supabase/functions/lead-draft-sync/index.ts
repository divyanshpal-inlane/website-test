// Keeps the Cratio lead drafts up to date (SHADOW mode: it builds drafts and the record that WOULD be sent, and sends nothing).
// Called every few minutes by pg_cron. Not a public endpoint: it requires the shared secret in the `x-cron-secret` header.
// OFF until app_settings.cratio_lead_sync has a mode and a start time.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { serviceClient } from "../_shared/client.ts";
import { syncDrafts } from "../_shared/leadDraftStore.ts";
import { hasFunnelRestCredentials } from "../_shared/cratioFunnelRest.ts";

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
    const summary = await syncDrafts({ client: serviceClient(), canUpdateCratio: hasFunnelRestCredentials((key) => Deno.env.get(key)) });
    return jsonResponse({ ok: true, ...summary });
  } catch (error) {
    console.error("lead-draft-sync: failed", error instanceof Error ? error.message : error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong." } }, 500);
  }
});
