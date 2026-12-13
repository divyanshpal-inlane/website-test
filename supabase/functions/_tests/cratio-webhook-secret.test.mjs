// The Cratio webhook secret: sent as x-webhook-secret to the lead webhook only, and only when it is set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cratioHeaders } from "../_shared/cratioWebhook.ts";

const URL_LEAD = "https://api.cratio.com/x?id=1";
const env = (o) => (n) => o[n];

test("the secret goes with the lead webhook, never to another integration, and not at all when it is not set", () => {
  assert.equal(cratioHeaders(URL_LEAD, env({ CRATIO_WEBHOOK_URL: URL_LEAD, CRATIO_WEBHOOK_SECRET: "s3cret" }))["x-webhook-secret"], "s3cret");
  assert.equal(cratioHeaders(URL_LEAD, env({ CRATIO_DP_WEBHOOK_URL: URL_LEAD, CRATIO_WEBHOOK_SECRET: "s3cret" }))["x-webhook-secret"], "s3cret");
  assert.equal(cratioHeaders("https://other/rto", env({ CRATIO_WEBHOOK_URL: URL_LEAD, CRATIO_RTO_WEBHOOK_URL: "https://other/rto", CRATIO_WEBHOOK_SECRET: "s3cret" }))["x-webhook-secret"], undefined);
  assert.deepEqual(cratioHeaders(URL_LEAD, env({ CRATIO_WEBHOOK_URL: URL_LEAD })), { "Content-Type": "application/json", Accept: "application/json" });
  assert.deepEqual(Object.keys(cratioHeaders(URL_LEAD, env({ CRATIO_WEBHOOK_URL: URL_LEAD, CRATIO_WEBHOOK_SECRET: "  " }))), ["Content-Type", "Accept"]);
});

test("every function that posts a lead uses the helper", () => {
  for (const f of ["_shared/cratioSender.ts", "_shared/licenceActions.ts", "_shared/dpHandler.ts", "_shared/abandonedLead.ts", "_shared/priorityHoldHandler.ts", "capture-lead/index.ts", "price-unlock-capture/index.ts"]) {
    assert.match(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /headers: cratioHeaders\(url,/, f);
  }
});
