// Keeps the funnel_lead_drafts table up to date (see leadDraft.ts). SHADOW MODE: this module only reads the funnel's own
// tables and writes funnel_lead_drafts. It never calls Cratio (there is deliberately no network access here at all), and a
// failure here can never touch a payment, a booking or a lead: every entry point used by other code swallows its errors.

import {
  buildCratioRecord,
  DRAFT_VERSION,
  buildDraft,
  decide,
  readSyncSettings,
  stableHash,
  describeDropOff,
  type DraftSources,
  type EventRow,
  type SyncSettings,
} from "./leadDraft.ts";

import { completedFunnelBookings, isPaymentStage, PAID_PRIORITY_STATUSES } from "./funnelPurchase.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

const LEAD_COLUMNS = "id, name, email, phone_normalized, lead_source, created_at, last_activity_at, locality, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid";
const BOOKING_COLUMNS =
  "id, status, learner_id, case_type, course_id, course_name, course_price, total_amount, installment_mode, installment1_amount, licence_type, latitude, longitude, service_requirement, qualification, rto_lines, gateway_reference, two_wheeler_answer, location_name, learner_preferences, created_at, updated_at";
const LOOKBACK_DAYS = 14;
const PAYMENT_RECHECK_MS = 15 * 60_000;
export const BATCH_SIZE = 100;
const HISTORY_CAP = 20;
/** A customer's lead is sent at most this many times (the first lead, then UPDATE leads as the journey moves on). */
export const MAX_SENDS = 3;

export async function loadSettings(client: Db): Promise<SyncSettings> {
  const { data } = await client.from("app_settings").select("value").eq("key", "cratio_lead_sync").maybeSingle();
  return readSyncSettings(data?.value);
}

const phoneFormats = (p10: string) => [p10, `91${p10}`, `+91${p10}`];

export async function loadSources(client: Db, lead: Record<string, unknown>): Promise<DraftSources> {
  const leadId = String(lead.id);
  const phone10 = String(lead.phone_normalized);
  const events: EventRow[] = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const query = client.from("lead_events").select("event_name, occurred_at, page_path, properties")
      .eq("lead_id", leadId).order("occurred_at", { ascending: true }).order("id", { ascending: true });
    const { data, error } = await (typeof query.range === "function" ? query.range(offset, offset + pageSize - 1) : query);
    if (error) throw error;
    events.push(...(data ?? []));
    if (typeof query.range !== "function" || (data?.length ?? 0) < pageSize) break;
  }
  const { data: learners } = await client.from("Learner").select("id, created_at").in("phone", phoneFormats(phone10));
  const learnerIds = ((learners ?? []) as Array<{ id: string }>).map((l) => l.id);
  // a returning customer: this phone had a Lane account BEFORE the visitor filled the funnel form
  const existingCustomer = ((learners ?? []) as Array<{ created_at?: string | null }>).some((l) => !!l.created_at && String(l.created_at) < String(lead.created_at));
  // the same person with another number: another lead with the same email
  const email = typeof lead.email === "string" ? lead.email.trim() : "";
  const { data: sameEmail } = email ? await client.from("funnel_leads").select("phone_normalized").ilike("email", email).neq("phone_normalized", phone10).limit(5) : { data: [] };
  const otherNumbers = ((sameEmail ?? []) as Array<{ phone_normalized: string | null }>).map((r) => String(r.phone_normalized ?? "")).filter(Boolean);
  const { data: bookingRows, error: bookingError } = learnerIds.length
    ? await client.from("booking").select(BOOKING_COLUMNS).in("learner_id", learnerIds).order("created_at", { ascending: false })
    : { data: [], error: null };
  if (bookingError) throw bookingError;
  const bookings = await completedFunnelBookings<DraftSources["bookings"][number]>(client, bookingRows ?? []);
  const bookingIds = ((bookings ?? []) as Array<{ id: string }>).map((b) => b.id);
  const { data: lessons } = bookingIds.length
    ? await client.from("Schedule").select("booking_id, date, start_time, status, instructor_id").in("booking_id", bookingIds).limit(200)
    : { data: [] };
  const instructorIds = [...new Set(((lessons ?? []) as Array<{ instructor_id?: string | null }>).map((l) => l.instructor_id).filter(Boolean))] as string[];
  const { data: instructorRows } = instructorIds.length ? await client.from("Instructor").select("id_instructor, name").in("id_instructor", instructorIds) : { data: [] };
  const instructorName = new Map(((instructorRows ?? []) as Array<{ id_instructor: string; name: string | null }>).map((i) => [String(i.id_instructor), i.name]));
  const lessonsWithInstructor = ((lessons ?? []) as Array<{ instructor_id?: string | null }>).map((l) => ({ ...l, instructor_name: l.instructor_id ? instructorName.get(l.instructor_id) ?? null : null }));
  const { data: decisions } = bookingIds.length
    ? await client.from("funnel_review_decisions").select("booking_id, decision, reason, decided_at").in("booking_id", bookingIds).order("decided_at", { ascending: false }).limit(20)
    : { data: [] };
  const { data: shortages, error: shortageError } = await client.from("funnel_instructor_shortages").select("id, payment_status, service, licence_type, latitude, longitude, course_name, course_price, dp_amount, payment_id, created_at, paid_at").or(`lead_id.eq.${leadId},phone_normalized.eq.${phone10}`);
  const { data: priorityHolds, error: priorityError } = await client.from("funnel_priority_holds").select("id, course_id, amount, has_four_wheeler_dl, gateway_payment_id, created_at, paid_at").eq("phone_normalized", phone10).in("status", PAID_PRIORITY_STATUSES);
  if (shortageError || priorityError) throw shortageError || priorityError;
  const priorityPayments = await Promise.all((priorityHolds ?? []).map(async (hold: { id: string; course_id: string; amount: number; has_four_wheeler_dl?: boolean; gateway_payment_id?: string; created_at: string; paid_at?: string }) => {
    const { data: course } = await client.from("Courses").select("name, price").eq("id", hold.course_id).maybeSingle();
    return { id: hold.id, payment_status: "paid", dp_amount: hold.amount, course_name: course?.name, course_price: course?.price, payment_id: hold.gateway_payment_id, licence_type: hold.has_four_wheeler_dl ? "DL" : null, created_at: hold.created_at, paid_at: hold.paid_at };
  }));
  const { data: callbacks } = await client.from("funnel_callback_requests").select("reason, created_at, updated_at, preferred_time").eq("lead_id", leadId);

  const evs = events;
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
    bookings: ((bookings ?? []) as DraftSources["bookings"]).map((booking) => ({
      ...booking,
      paid_at: booking.paid_at ?? evs.find((event) => ["payment_success", "booking_confirmed"].includes(event.event_name) && event.properties?.booking_id === booking.id)?.occurred_at,
    })),
    shortages: [...(shortages ?? []), ...priorityPayments] as DraftSources["shortages"],
    callbacks: (callbacks ?? []) as DraftSources["callbacks"],
    lessons: lessonsWithInstructor as DraftSources["lessons"],
    decisions: (decisions ?? []) as DraftSources["decisions"],
    eventCourse,
    existingCustomer,
    otherNumbers,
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
  const { data: existing, error: existingError } = await client.from("funnel_lead_drafts").select("*").eq("phone10", phone10).maybeSingle();
  if (existingError) throw existingError;
  const src = await loadSources(client, lead);
  let draft = buildDraft(src);
  const locked = isPaymentStage(existing?.end_reason);
  if (locked && existing.draft) {
    const ops = draft.payment.bookingId && draft.payment.bookingId === existing.draft.payment.bookingId ? draft.ops : existing.draft.ops;
    draft = { ...existing.draft, v: draft.v, tracking: draft.tracking, ops };
  }
  const decision = locked ? { state: "ready" as const, endReason: existing.end_reason } : decide(src, draft, settings, now);
  if (draft.tracking && !locked && draft.payment.status === "none" && !draft.callback.requested && decision.endReason &&
      ["abandoned", "left_early", "left_at_payment", "slots_taken", "dp_not_paid", "outside_area", "no_slot", "payment_failed"].includes(decision.endReason) &&
      now.getTime() - Date.parse(draft.lead.lastActivityAt) >= settings.waitMinutes * 60_000) {
    draft.tracking.dropOff = describeDropOff(draft.journey.lastStep, draft.lead.lastActivityAt, draft.tracking.events);
  }
  const cr = decision.state === "ready" && decision.endReason ? buildCratioRecord(draft, decision.endReason, settings) : null;
  const payload = cr ? { reason: decision.endReason, record: cr.record, missing: cr.missing } : null;
  const hash = payload ? stableHash(payload) : null;

  const nowIso = now.toISOString();
  const history: Array<Record<string, unknown>> = Array.isArray(existing?.history) ? [...existing.history] : [];

  // An in-flight delivery owns the row until the sender finishes and rechecks payment.
  if (existing?.state === "sending" && !locked && isPaymentStage(decision.endReason)) {
    return { phone10, state: existing.state, endReason: existing.end_reason, changed: false };
  }
  const sentCount = (Array.isArray(existing?.history) ? existing.history : []).filter((h: { state?: string }) => h?.state === "sent").length;
  // A changed path/drop-off is re-sent ONLY when the lead can be UPDATED in place: the REST route returns the lead's Form ID. The webhook can only
  // create, so a path change alone must never post a second lead for the same customer.
  const restChanged = existing?.state === "sent" && Boolean(existing.cratio_form_id) &&
    Boolean(existing.end_reason) && stableHash(existing.draft?.tracking ?? null) !== stableHash(draft.tracking ?? null);
  const upgrade =
    restChanged || (!!existing && !locked && decision.state === "ready" && !!decision.endReason &&
    (isPaymentStage(decision.endReason) ? ["sent", "failed", "unclear"].includes(existing.state)
      : existing.state === "sent" && settings.send.upgradeResend && decision.endReason !== existing.end_reason && sentCount < MAX_SENDS));
  const owned = existing && ["sending", "sent", "failed", "unclear"].includes(existing.state) && !upgrade;
  const state = restChanged ? "ready" : owned ? existing.state : decision.state;
  const latestCompletedAction = existing?.state === "sent" && !locked && decision.state === "ready";
  const endReason = restChanged && !decision.endReason ? existing.end_reason : owned && !latestCompletedAction ? existing.end_reason : decision.endReason;
  const changed = !existing || existing.state !== state || existing.end_reason !== endReason || (!owned && existing.payload_hash !== hash);

  if (changed && !owned) history.push(upgrade ? { at: nowIso, state, reason: endReason, hash, note: `moved on after the lead was sent as ${existing.end_reason}: UPDATE lead will be sent` } : { at: nowIso, state, reason: endReason, hash });
  // The sender owns this draft (the lead already went, or is being handled): a journey that moves on afterwards is only noted.
  if (owned && decision.state === "ready" && decision.endReason && decision.endReason !== existing.end_reason) {
    const last = history[history.length - 1] as { note?: string; reason?: string } | undefined;
    if (!(last && last.note === "journey changed after send (not re-sent)" && last.reason === decision.endReason)) history.push({ at: nowIso, note: "journey changed after send (not re-sent)", reason: decision.endReason });
  }
  const row = {
    phone10,
    lead_id: draft.lead.id,
    schema_version: draft.v,
    draft,
    state,
    end_reason: endReason,
    ended_at: owned && !latestCompletedAction ? existing.ended_at : endReason ? (existing?.end_reason === endReason && existing?.ended_at ? existing.ended_at : nowIso) : null,
    ...(upgrade ? { attempts: 0, last_error: null } : {}),
    last_activity_at: draft.lead.lastActivityAt,
    payload: owned ? existing.payload : payload,
    payload_hash: owned ? existing.payload_hash : hash,
    history: history.slice(-HISTORY_CAP),
    updated_at: nowIso,
  };
  let write = existing
    ? client.from("funnel_lead_drafts").update(row).eq("phone10", phone10).eq("state", existing.state)
    : client.from("funnel_lead_drafts").upsert(row, { onConflict: "phone10", ignoreDuplicates: true });
  if (existing) write = existing.end_reason ? write.eq("end_reason", existing.end_reason) : write.is("end_reason", null);
  if (existing?.updated_at) write = write.eq("updated_at", existing.updated_at);
  const { error } = await write.select("phone10");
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
  const { data: drafts } = await client.from("funnel_lead_drafts").select("phone10, state, end_reason, last_activity_at, updated_at, schema_version").in("phone10", rows.map((r) => String(r.phone_normalized)));
  type SweepDraft = { phone10: string; state: string; end_reason: string | null; last_activity_at: string | null; updated_at: string; schema_version?: number };
  const byPhone = new Map<string, SweepDraft>(((drafts ?? []) as SweepDraft[]).map((d) => [d.phone10, d]));
  const quietMs = settings.waitMinutes * 60_000;

  let budget = deps.limit ?? BATCH_SIZE;
  for (const lead of rows) {
    if (budget <= 0) break;
    const d = byPhone.get(String(lead.phone_normalized));
    const activity = String(lead.last_activity_at ?? lead.created_at);
    const needs =
      !d ||
      (d.schema_version ?? 0) < DRAFT_VERSION ||
      activity > String(d.last_activity_at ?? "") ||
      (d.state === "draft" && now.getTime() - Date.parse(activity) >= quietMs) ||
      (d.state !== "excluded" && d.state !== "sending" && !isPaymentStage(d.end_reason) && now.getTime() - Date.parse(d.updated_at) >= PAYMENT_RECHECK_MS);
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
