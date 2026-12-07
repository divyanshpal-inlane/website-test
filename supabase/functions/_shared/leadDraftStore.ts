// Keeps the funnel_lead_drafts table up to date (see leadDraft.ts). SHADOW MODE: this module only reads the funnel's own
// tables and writes funnel_lead_drafts. It never calls Cratio (there is deliberately no network access here at all), and a
// failure here can never touch a payment, a booking or a lead: every entry point used by other code swallows its errors.

import {
  buildCratioRecord,
  buildDraft,
  decide,
  readSyncSettings,
  stableHash,
  type DraftSources,
  type EventRow,
  type SyncSettings,
} from "./leadDraft.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

const LEAD_COLUMNS = "id, name, email, phone_normalized, lead_source, created_at, last_activity_at, locality, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid";
const BOOKING_COLUMNS =
  "id, status, case_type, course_id, course_name, total_amount, installment_mode, installment1_amount, licence_type, service_requirement, qualification, rto_lines, two_wheeler_answer, location_name, learner_preferences, created_at";
const LOOKBACK_DAYS = 14;
export const BATCH_SIZE = 100;
const HISTORY_CAP = 20;

export async function loadSettings(client: Db): Promise<SyncSettings> {
  const { data } = await client.from("app_settings").select("value").eq("key", "cratio_lead_sync").maybeSingle();
  return readSyncSettings(data?.value);
}

const phoneFormats = (p10: string) => [p10, `91${p10}`, `+91${p10}`];

async function loadSources(client: Db, lead: Record<string, unknown>): Promise<DraftSources> {
  const leadId = String(lead.id);
  const phone10 = String(lead.phone_normalized);
  const { data: events } = await client
    .from("lead_events")
    .select("event_name, occurred_at, page_path, properties")
    .eq("lead_id", leadId)
    .order("occurred_at", { ascending: true })
    .limit(500);
  const { data: learners } = await client.from("Learner").select("id").in("phone", phoneFormats(phone10));
  const learnerIds = ((learners ?? []) as Array<{ id: string }>).map((l) => l.id);
  const { data: bookings } = learnerIds.length
    ? await client.from("booking").select(BOOKING_COLUMNS).in("learner_id", learnerIds).order("created_at", { ascending: false }).limit(10)
    : { data: [] };
  const bookingIds = ((bookings ?? []) as Array<{ id: string }>).map((b) => b.id);
  const { data: lessons } = bookingIds.length
    ? await client.from("Schedule").select("booking_id, date, start_time, status").in("booking_id", bookingIds).limit(200)
    : { data: [] };
  const { data: decisions } = bookingIds.length
    ? await client.from("funnel_review_decisions").select("booking_id, decision, reason, decided_at").in("booking_id", bookingIds).order("decided_at", { ascending: false }).limit(20)
    : { data: [] };
  const { data: shortages } = await client.from("funnel_instructor_shortages").select("id, payment_status, service, licence_type, course_name, dp_amount, created_at").eq("lead_id", leadId);
  const { data: callbacks } = await client.from("funnel_callback_requests").select("reason, created_at, preferred_time").eq("lead_id", leadId);

  const evs = (events ?? []) as EventRow[];
  let eventCourse: DraftSources["eventCourse"] = null;
  const ce = [...evs].reverse().find((e) => e.event_name === "course_selected");
  const courseId = typeof ce?.properties?.course_id === "string" ? (ce.properties.course_id as string) : "";
  if (courseId) {
    const { data: c } = await client.from("Courses").select("name, total_lessons, price").eq("id", courseId).maybeSingle();
    if (c) eventCourse = { id: courseId, name: c.name ?? null, price: c.price == null ? null : Number(c.price), lessons: c.total_lessons ?? null };
  }
  return {
    lead: {
      id: leadId,
      name: lead.name as string | null,
      email: lead.email as string | null,
      phone10,
      lead_source: (lead.lead_source as string | null) ?? null,
      created_at: String(lead.created_at),
      last_activity_at: (lead.last_activity_at as string | null) ?? null,
      locality: lead.locality as string | null,
      utm_source: lead.utm_source as string | null,
      utm_medium: lead.utm_medium as string | null,
      utm_campaign: lead.utm_campaign as string | null,
      utm_content: lead.utm_content as string | null,
      utm_term: lead.utm_term as string | null,
      gclid: lead.gclid as string | null,
    },
    events: evs,
    bookings: (bookings ?? []) as DraftSources["bookings"],
    shortages: (shortages ?? []) as DraftSources["shortages"],
    callbacks: (callbacks ?? []) as DraftSources["callbacks"],
    lessons: (lessons ?? []) as DraftSources["lessons"],
    decisions: (decisions ?? []) as DraftSources["decisions"],
    eventCourse,
  };
}

export interface SyncResult {
  phone10: string;
  state: string;
  endReason: string | null;
  changed: boolean;
}

/** Rebuild one lead's draft and store it. Idempotent: running it again with nothing new changes nothing. */
export async function syncLead(client: Db, lead: Record<string, unknown>, settings: SyncSettings, now: Date): Promise<SyncResult> {
  const phone10 = String(lead.phone_normalized);
  const src = await loadSources(client, lead);
  const draft = buildDraft(src);
  const decision = decide(src, draft, settings, now);
  const cr = decision.state === "ready" && decision.endReason ? buildCratioRecord(draft, decision.endReason, settings) : null;
  const payload = cr ? { reason: decision.endReason, record: cr.record, missing: cr.missing } : null;
  const hash = payload ? stableHash(payload) : null;

  const { data: existing } = await client.from("funnel_lead_drafts").select("*").eq("phone10", phone10).maybeSingle();
  const nowIso = now.toISOString();
  const history: Array<Record<string, unknown>> = Array.isArray(existing?.history) ? [...existing.history] : [];

  // Once a sender has taken the draft (sending / sent) its state belongs to the sender: only the draft JSON is refreshed.
  const owned = existing && (existing.state === "sending" || existing.state === "sent");
  const state = owned ? existing.state : decision.state;
  const endReason = owned ? existing.end_reason : decision.endReason;
  const changed = !existing || existing.state !== state || existing.end_reason !== endReason || (!owned && existing.payload_hash !== hash);

  if (changed && !owned) history.push({ at: nowIso, state, reason: endReason, hash });
  const row = {
    phone10,
    lead_id: draft.lead.id,
    schema_version: draft.v,
    draft,
    state,
    end_reason: endReason,
    ended_at: owned ? existing.ended_at : state === "ready" ? (existing?.end_reason === endReason && existing?.ended_at ? existing.ended_at : nowIso) : null,
    last_activity_at: draft.lead.lastActivityAt,
    payload: owned ? existing.payload : payload,
    payload_hash: owned ? existing.payload_hash : hash,
    history: history.slice(-HISTORY_CAP),
    updated_at: nowIso,
  };
  const { error } = await client.from("funnel_lead_drafts").upsert(row, { onConflict: "phone10" });
  if (error) throw error;
  return { phone10, state: String(state), endReason: endReason ? String(endReason) : null, changed };
}

export interface SyncSummary {
  mode: string;
  considered: number;
  synced: number;
  changed: number;
  failed: number;
  ready: number;
  excluded: number;
  disabled?: string;
}

/** The periodic sweep: drafts for every recent funnel lead that is new, has had activity since, or has gone quiet. */
export async function syncDrafts(deps: { client: Db; now?: () => Date; limit?: number }): Promise<SyncSummary> {
  const { client } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const settings = await loadSettings(client);
  const summary: SyncSummary = { mode: settings.mode, considered: 0, synced: 0, changed: 0, failed: 0, ready: 0, excluded: 0 };
  if (settings.mode === "off" || !settings.enabledFrom) return { ...summary, disabled: "off" };

  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const from = settings.enabledFrom > since ? settings.enabledFrom : since;
  const { data: leads, error } = await client
    .from("funnel_leads")
    .select(LEAD_COLUMNS)
    .gte("created_at", settings.enabledFrom)
    .gte("last_activity_at", from)
    .order("last_activity_at", { ascending: false })
    .limit(300);
  if (error) throw error;
  const rows = (leads ?? []) as Array<Record<string, unknown>>;
  if (rows.length === 0) return summary;
  const { data: drafts } = await client.from("funnel_lead_drafts").select("phone10, state, last_activity_at").in("phone10", rows.map((r) => String(r.phone_normalized)));
  const byPhone = new Map<string, { state: string; last_activity_at: string | null }>(((drafts ?? []) as Array<{ phone10: string; state: string; last_activity_at: string | null }>).map((d) => [d.phone10, d]));
  const quietMs = settings.waitMinutes * 60_000;

  let budget = deps.limit ?? BATCH_SIZE;
  for (const lead of rows) {
    if (budget <= 0) break;
    const d = byPhone.get(String(lead.phone_normalized));
    const activity = String(lead.last_activity_at ?? lead.created_at);
    const needs =
      !d ||
      activity > String(d.last_activity_at ?? "") ||
      (d.state === "draft" && now.getTime() - Date.parse(activity) >= quietMs);
    if (!needs) continue;
    summary.considered++;
    budget--;
    try {
      const r = await syncLead(client, lead, settings, now);
      summary.synced++;
      if (r.changed) summary.changed++;
      if (r.state === "ready") summary.ready++;
      if (r.state === "excluded") summary.excluded++;
    } catch (e) {
      summary.failed++;
      console.error("lead-draft: sync failed", String(lead.id), e instanceof Error ? e.message : e);
    }
  }
  return summary;
}

// ───────────────── entry points for other code (best-effort: they never throw) ─────────────────

async function syncByLeadFilter(client: Db, filter: (q: Db) => Db, now?: () => Date): Promise<void> {
  try {
    const settings = await loadSettings(client);
    if (settings.mode === "off" || !settings.enabledFrom) return;
    const { data } = await filter(client.from("funnel_leads").select(LEAD_COLUMNS).gte("created_at", settings.enabledFrom)).limit(1).maybeSingle();
    if (data) await syncLead(client, data, settings, (now ?? (() => new Date()))());
  } catch (e) {
    console.error("lead-draft: hook failed (ignored)", e instanceof Error ? e.message : e);
  }
}

export const syncDraftForPhone = (client: Db, phone10: string, now?: () => Date) => syncByLeadFilter(client, (q) => q.eq("phone_normalized", phone10), now);
export const syncDraftForLeadId = (client: Db, leadId: string, now?: () => Date) => syncByLeadFilter(client, (q) => q.eq("id", leadId), now);

/** After a booking is paid: refresh the draft of the person who booked. */
export async function syncDraftAfterBooking(client: Db, bookingId: string, now?: () => Date): Promise<void> {
  try {
    const { data: b } = await client.from("booking").select("learner_id").eq("id", bookingId).maybeSingle();
    if (!b?.learner_id) return;
    const { data: l } = await client.from("Learner").select("phone").eq("id", b.learner_id).maybeSingle();
    const p10 = String(l?.phone ?? "").replace(/\D/g, "").slice(-10);
    if (p10) await syncDraftForPhone(client, p10, now);
  } catch (e) {
    console.error("lead-draft: after-booking hook failed (ignored)", e instanceof Error ? e.message : e);
  }
}

/** After a down payment is paid. */
export async function syncDraftAfterShortage(client: Db, shortageId: string, now?: () => Date): Promise<void> {
  try {
    const { data: s } = await client.from("funnel_instructor_shortages").select("lead_id").eq("id", shortageId).maybeSingle();
    if (s?.lead_id) await syncDraftForLeadId(client, String(s.lead_id), now);
  } catch (e) {
    console.error("lead-draft: after-shortage hook failed (ignored)", e instanceof Error ? e.message : e);
  }
}
