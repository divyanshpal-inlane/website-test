// The headers of a post to the Cratio lead webhook.
//
// The new Cratio webhook asks for its secret key as the `x-webhook-secret` header on every request. The secret lives in the function
// secret CRATIO_WEBHOOK_SECRET (never in a file). It is sent ONLY to the lead webhook (CRATIO_WEBHOOK_URL / CRATIO_DP_WEBHOOK_URL), never to
// another integration (the RTO webhook), and only when it is set: with no secret the headers are exactly what they were.
//
// Pure of Deno: the environment is passed in.

export function cratioHeaders(url: string, env: (name: string) => string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  const secret = (env("CRATIO_WEBHOOK_SECRET") ?? "").trim();
  const leadUrls = [env("CRATIO_WEBHOOK_URL"), env("CRATIO_DP_WEBHOOK_URL"), env("VITE_CRATIO_WEBHOOK_URL")].map((u) => (u ?? "").trim()).filter(Boolean);
  if (secret && leadUrls.includes(url.trim())) headers["x-webhook-secret"] = secret;
  return headers;
}
