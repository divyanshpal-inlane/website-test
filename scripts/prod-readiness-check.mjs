#!/usr/bin/env node
// Read-only production readiness check for the Website funnel. Run it before and after every release or setting change.
//
//   SUPABASE_URL=https://<ref>.supabase.co \
//   FUNNEL_ORIGINS=https://inlane.in,https://www.inlane.in \
//   [SUPABASE_ACCESS_TOKEN=...]   # optional: also checks secret NAMES and database settings (never prints values)
//   node scripts/prod-readiness-check.mjs
//
// It asserts, for EVERY origin a customer can use, the things that are gated per origin and have silently been off before:
// live payments, phone OTP, the Website price sheet, instalments, reservation deposit, and that every funnel function answers.
// Exit code 1 when anything fails. Nothing is written, no OTP is sent, no order or booking is created.
import { readFileSync } from "node:fs";

const URL_ = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
const ORIGINS = (process.env.FUNNEL_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN || "";
if (!URL_ || !ORIGINS.length) { console.error("Set SUPABASE_URL and FUNNEL_ORIGINS (comma separated)."); process.exit(2); }
const REF = new URL(URL_).hostname.split(".")[0];
const expected = JSON.parse(readFileSync(new URL("./prod-readiness.expected.json", import.meta.url), "utf8"));

let failed = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { failed++; console.log(`  FAIL  ${m}`); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

async function post(fn, origin, body = {}) {
  const res = await fetch(`${URL_}/functions/v1/${fn}`, {
    method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body),
  });
  let json = null; try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
}
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9+]+/g, " ").trim();

for (const origin of ORIGINS) {
  console.log(`\n== ${origin}`);
  const cfg = await post("get-booking-config", origin);
  if (cfg.status !== 200 || !cfg.json?.rules) { bad(`get-booking-config answered ${cfg.status}`); continue; }
  const { rules, courses = [], addons = [] } = cfg.json;
  check(cfg.json.enabled === true, "booking is enabled");
  check(cfg.json.gateway === "razorpay", `gateway is razorpay (${cfg.json.gateway})`);
  check(rules.paymentMode === "live", `payment mode is live (${rules.paymentMode})`);
  check(rules.contactOtpEnabled === true, `phone OTP is ON for this origin (${rules.contactOtpEnabled})`);
  check(JSON.stringify(rules.installmentModes) === JSON.stringify(expected.installmentModes), `instalment modes ${JSON.stringify(rules.installmentModes)}`);
  check(rules.softHoldMinutes === expected.softHoldMinutes && rules.holdMinutes === expected.holdMinutes, `holds ${rules.softHoldMinutes}/${rules.holdMinutes} min`);
  for (const [name, price] of Object.entries(expected.coursePrices)) {
    const row = courses.find((c) => (name.startsWith("Mini") ? norm(c.name) === norm(name) : norm(c.name).includes(norm(name))));
    check(row && Number(row.price) === price, `price ${name}: ${row ? row.price : "missing"} (want ${price})`);
  }
  for (const [code, price] of Object.entries(expected.addonPrices)) {
    const row = addons.find((a) => a.code === code);
    check(row && Number(row.price) === price, `licence add-on ${code}: ${row ? row.price : "missing"} (want ${price})`);
  }
  const dp = await post("priority-hold", origin, { action: "config" });
  check(dp.json?.enabled === true && dp.json.paymentMode === "live", `reservation deposit enabled, live (${JSON.stringify(dp.json)})`);
  check(dp.json?.amount === expected.deposit.amount && dp.json?.noLicenceAmount === expected.deposit.noLicenceAmount,
    `deposit amounts ${dp.json?.amount}/${dp.json?.noLicenceAmount} (want ${expected.deposit.amount}/${expected.deposit.noLicenceAmount})`);
  const otp = await post("funnel-contact-otp", origin, { action: "send", channel: "phone", destination: "0", client_session_id: "00000000-0000-4000-8000-000000000000" });
  check(otp.json?.error?.code === "validation_error", `OTP endpoint accepts this origin (answered ${otp.status} ${otp.json?.error?.code})`);
  const cb = await fetch(`${origin}/book`, { redirect: "follow" });
  const html = await cb.text();
  check(cb.status === 200, `/book answers ${cb.status}`);
  const bundles = [...html.matchAll(/(?:src|href)="([^"]*assets\/[^"]+\.js)"/g)].map((m) => new URL(m[1], origin + "/").href);
  let hasProject = false, hasFunnel = false;
  for (const href of bundles.slice(0, 12)) {
    const js = await (await fetch(href)).text();
    if (js.includes(REF)) hasProject = true;
    if (js.includes("funnel-entry-capture")) hasFunnel = true;
    if (hasProject && hasFunnel) break;
  }
  check(hasProject, "the live site bundle points at this Supabase project");
  check(hasFunnel, "the live site bundle contains the funnel (not an older build)");
}

console.log("\n== edge functions answer (no 404 / 5xx on an empty call)");
for (const fn of expected.functions) {
  const r = await post(fn, ORIGINS[0]);
  check(r.status !== 404 && r.status < 500, `${fn} -> ${r.status}`);
}
const unsigned = await post("booking-razorpay-webhook", ORIGINS[0]);
check(unsigned.status === 400 || unsigned.status === 401, `webhook rejects unsigned calls (${unsigned.status})`);

if (TOKEN) {
  console.log("\n== secrets (names only) and database settings");
  const api = (p, init) => fetch(`https://api.supabase.com/v1/projects/${REF}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
  const names = new Set((await (await api("/secrets")).json()).map((s) => s.name));
  for (const n of expected.requiredSecrets) check(names.has(n), `secret ${n} is set`);
  const sql = async (query) => (await (await api("/database/query", { method: "POST", body: JSON.stringify({ query }) })).json());
  const flow = (await sql("select value from app_settings where key='booking_flow'"))[0]?.value || {};
  check(flow.payment_mode === "live" && flow.booking_gateway_test === false && flow.deposit_gateway_test === false, "booking_flow is live with test gateways off");
  const sheet = (await sql("select value from app_settings where key='website_catalogue_pricing'"))[0]?.value;
  check(Boolean(sheet?.courses && Object.keys(sheet.courses).length >= 11), "website price sheet is present");
  // Ops visibility: every state a Website lesson can be in must be handled by the overlay function (docs/ops-visibility-contract.md).
  const known = new Set(expected.websiteLessonStates);
  const live = await sql("select distinct status from \"Schedule\" where booking_id is not null");
  const unknown = live.map((row) => row.status).filter((status) => !known.has(status));
  check(unknown.length === 0, unknown.length ? `Website lessons exist in statuses the contract does not know: ${unknown.join(", ")}` : "every live Website lesson status is in the Ops visibility contract");
  const overlay = (await sql("select pg_get_functiondef('public.get_active_website_slot_holds(uuid)'::regprocedure) d"))[0]?.d || "";
  for (const state of expected.overlayStates) check(overlay.includes(`'${state}'`), `the Ops overlay function handles ${state}`);
  const grants = (await sql("select has_function_privilege('anon','public.get_active_website_slot_holds(uuid)','execute') a, has_function_privilege('authenticated','public.get_active_website_slot_holds(uuid)','execute') u"))[0] || {};
  check(grants.a === false && grants.u === true, "the Ops overlay function is for logged-in staff only");
  const cratio = await sql("select count(*)::int n from app_settings where key ilike '%cratio%'");
  check(cratio[0]?.n > 0, "Cratio settings exist");
} else {
  console.log("\n(skipped secret/database checks: set SUPABASE_ACCESS_TOKEN to include them)");
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
