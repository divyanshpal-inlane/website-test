// Retries the funnel's post-payment work (Cratio lead, sales-call task) that failed the first time.
// Called every few minutes by pg_cron with the shared secret in `x-cron-secret`. Not a public endpoint.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { serviceClient } from "../_shared/client.ts";
import { processOutbox } from "../_shared/outbox.ts";
import { buildHandlers } from "../_shared/licenceActions.ts";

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
  if (!sameSecret(req.headers.get("x-cron-secret") ?? "", Deno.env.get("FUNNEL_CRON_SECRET") ?? "")) {
    return jsonResponse({ error: { code: "unauthorized", message: "Not allowed." } }, 401);
  }
  try {
    const client = serviceClient();
    const summary = await processOutbox(client, buildHandlers({ client, env: (n) => Deno.env.get(n), fetchFn: fetch }));
    return jsonResponse({ ok: true, ...summary });
  } catch (error) {
    console.error("funnel-outbox-retry: failed", error instanceof Error ? error.message : error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong." } }, 500);
  }
});
