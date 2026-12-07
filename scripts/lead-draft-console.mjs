#!/usr/bin/env node
// Prints, in this console, the Cratio lead draft JSON for a funnel customer: what we know about them, whether their journey
// has ended, and the exact record that WOULD be sent to Cratio. READ ONLY: it runs SELECT queries and builds the draft with
// the real server code (supabase/functions/_shared/leadDraft.ts). It writes nothing and calls nothing in Cratio.
//
//   SUPABASE_ACCESS_TOKEN=... node scripts/lead-draft-console.mjs 9000000123           one customer, once
//   SUPABASE_ACCESS_TOKEN=... node scripts/lead-draft-console.mjs 9000000123 --watch   re-print whenever it changes
//   SUPABASE_ACCESS_TOKEN=... node scripts/lead-draft-console.mjs --latest --watch     follow the most recent funnel visitor
//   add --ended to preview the record as if the journey ended now (for example --ended=booking_paid)
//
// The token is read from the environment only (never stored). Project: csnzgfzxnscumvjefpon.

import { buildCratioRecord, buildDraft, buildNote, decide, readSyncSettings, stableHash, END_REASONS } from "../supabase/functions/_shared/leadDraft.ts";

const PROJECT = process.env.SUPABASE_PROJECT_REF || "csnzgfzxnscumvjefpon";
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN;
const args = process.argv.slice(2);
const phoneArg = args.find((a) => /^\d{10}$/.test(a));
const WATCH = args.includes("--watch");
const LATEST = args.includes("--latest") || !phoneArg;
const endedArg = args.find((a) => a === "--ended" || a.startsWith("--ended="));
const FORCE_END = endedArg ? (endedArg.split("=")[1] || "booking_paid") : null;

if (!TOKEN) {
  console.error("Set SUPABASE_ACCESS_TOKEN in this terminal first (it is only read, never stored).");
  process.exit(1);
}
if (FORCE_END && !END_REASONS.includes(FORCE_END)) {
  console.error(`--ended must be one of: ${END_REASONS.join(", ")}`);
  process.exit(1);
}

async function sql(query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${PROJECT}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`SQL failed (${r.status}): ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const color = (c, s) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);
const bold = (s) => color("1", s);
const green = (s) => color("32", s);
const yellow = (s) => color("33", s);
const dim = (s) => color("2", s);

const LEAD_COLS = "id, name, email, phone_normalized, lead_source, created_at, last_activity_at, locality, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid";
const BOOKING_COLS = "id, status, case_type, course_id, course_name, total_amount, installment_mode, installment1_amount, licence_type, service_requirement, qualification, rto_lines, two_wheeler_answer, location_name, learner_preferences, created_at";

async function findLead() {
  const where = phoneArg ? `where phone_normalized = ${lit(phoneArg)}` : "";
  const rows = await sql(`select ${LEAD_COLS} from funnel_leads ${where} order by last_activity_at desc nulls last limit 1`);
  return rows[0] || null;
}

async function loadSources(lead) {
  const leadId = lead.id;
  const p = lead.phone_normalized;
  const events = await sql(`select event_name, occurred_at, page_path, properties from lead_events where lead_id = ${lit(leadId)} order by occurred_at asc limit 500`);
  const learners = await sql(`select id from "Learner" where phone in (${lit(p)}, ${lit("91" + p)}, ${lit("+91" + p)})`);
  const ids = learners.map((l) => lit(l.id)).join(",");
  const bookings = ids ? await sql(`select ${BOOKING_COLS} from booking where learner_id in (${ids}) order by created_at desc limit 10`) : [];
  const bookingIds = bookings.map((b) => lit(b.id)).join(",");
  const lessons = bookingIds ? await sql(`select booking_id, date, start_time, status from "Schedule" where booking_id in (${bookingIds}) limit 200`) : [];
  const decisions = bookingIds ? await sql(`select booking_id, decision, reason, decided_at from funnel_review_decisions where booking_id in (${bookingIds}) order by decided_at desc limit 20`) : [];
  const shortages = await sql(`select id, payment_status, service, licence_type, course_name, dp_amount, created_at from funnel_instructor_shortages where lead_id = ${lit(leadId)}`);
  const callbacks = await sql(`select reason, created_at, preferred_time from funnel_callback_requests where lead_id = ${lit(leadId)}`);
  let eventCourse = null;
  const ce = [...events].reverse().find((e) => e.event_name === "course_selected");
  const courseId = typeof ce?.properties?.course_id === "string" ? ce.properties.course_id : "";
  if (courseId) {
    const c = (await sql(`select name, total_lessons, price from "Courses" where id = ${lit(courseId)} limit 1`))[0];
    if (c) eventCourse = { id: courseId, name: c.name ?? null, price: c.price == null ? null : Number(c.price), lessons: c.total_lessons ?? null };
  }
  return {
    lead: { ...lead, phone10: p },
    events,
    bookings,
    lessons,
    decisions,
    shortages,
    callbacks,
    eventCourse,
  };
}

async function snapshot() {
  const lead = await findLead();
  if (!lead) return null;
  const settingsRow = (await sql(`select value from app_settings where key = 'cratio_lead_sync'`))[0];
  const settings = readSyncSettings(settingsRow?.value);
  const src = await loadSources(lead);
  const draft = buildDraft(src);
  const decision = decide(src, draft, settings, new Date());
  const endReason = FORCE_END || decision.endReason;
  const cratio = endReason ? buildCratioRecord(draft, endReason, settings) : null;
  const stored = (await sql(`select state, end_reason, payload_hash, updated_at from funnel_lead_drafts where phone10 = ${lit(lead.phone_normalized)}`))[0] || null;
  return { settings, draft, decision, endReason, cratio, stored, forced: Boolean(FORCE_END), events: src.events.length };
}

function print(s) {
  const bar = "=".repeat(78);
  console.log(`\n${bar}\n${bold("LEAD DRAFT")}  ${s.draft.name || "(no name)"}  ${s.draft.phone10}   ${dim(new Date().toLocaleTimeString())}\n${bar}`);
  console.log(bold("\n1) What we know (the draft JSON, one per phone number)"));
  console.log(JSON.stringify(s.draft, null, 2));
  console.log(bold("\n2) Has the journey ended?"));
  const d = s.decision;
  console.log(`   state: ${d.state === "ready" ? green(d.state) : yellow(d.state)}   end reason: ${d.endReason ?? "-"}   ${dim(`(quiet wait: ${s.settings.waitMinutes} min; ${s.events} events recorded)`)}`);
  if (s.forced) console.log(yellow(`   PREVIEW: showing the record as if the journey ended now with "${s.endReason}".`));
  console.log(bold("\n3) The Cratio record that WOULD be sent (nothing is sent)"));
  if (!s.cratio) {
    console.log("   none yet: the journey has not ended (a lead is created only at an end). Use --ended=booking_paid to preview one.");
  } else {
    console.log(JSON.stringify(s.cratio.record, null, 2));
    console.log(s.cratio.missing.length ? yellow(`   not set yet (waiting for Sales): ${s.cratio.missing.join(", ")}`) : green("   all fields set"));
    console.log(dim(`   note text: ${buildNote(s.draft, s.endReason)}`));
    console.log(dim(`   fingerprint: ${stableHash({ reason: s.endReason, record: s.cratio.record, missing: s.cratio.missing })}`));
  }
  console.log(bold("\n4) What the server has stored for this phone"));
  console.log(s.stored ? `   state=${s.stored.state} end_reason=${s.stored.end_reason ?? "-"} updated=${s.stored.updated_at}` : "   no stored draft yet (it is written on the next sync, at most 5 minutes after activity)");
  console.log(dim(`\nMode: ${s.settings.mode}. Stage names: ${Object.keys(s.settings.stages).length ? JSON.stringify(s.settings.stages) : "not set"}. Lead source: ${s.settings.leadSource ?? "not set"}.`));
}

let lastKey = "";
async function once() {
  const s = await snapshot();
  if (!s) {
    console.log(phoneArg ? `No funnel lead found for ${phoneArg}.` : "No funnel leads found.");
    return;
  }
  const key = stableHash({ d: s.draft, dec: s.decision, c: s.cratio, e: s.endReason });
  if (key === lastKey) return;
  lastKey = key;
  print(s);
}

await once();
if (WATCH) {
  console.log(dim("\nWatching (every 3 seconds). Press Ctrl+C to stop."));
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      await once();
    } catch (e) {
      console.error(yellow(`read failed: ${e.message}`));
    }
  }
}
