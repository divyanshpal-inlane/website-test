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

import { loadPickup } from "./cratioPickup.ts";
import { completedFunnelBookings, isPaymentStage, PAID_DP_STATUSES, PAID_PRIORITY_STATUSES } from "./funnelPurchase.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

const LEAD_COLUMNS = "id, name, email, phone_normalized, lead_source, created_at, last_activity_at, locality, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid";
const BOOKING_COLUMNS =
  "id, status, learner_id, case_type, course_id, course_name, course_price, total_amount, installment_mode, installment1_amount, licence_type, hold_started_at, latitude, longitude, service_requirement, qualification, rto_lines, gateway_reference, payment_enrollment_id, two_wheeler_answer, location_name, learner_preferences, created_at, updated_at";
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

type LessonRow = { booking_id?: string | null; enrollment_id?: string | null; instructor_id?: string | null; date: string; start_time: string; status: string };

/** Attach the instructor's real name to each lesson. A row without an instructor gets no name. */
async function withInstructorNames<T extends LessonRow>(client: Db, lessons: T[]) {
  const instructorIds = [...new Set(lessons.map((l) => l.instructor_id).filter(Boolean))] as string[];
  const { data: instructorRows, error: instructorError } = instructorIds.length
    ? await client.from("Instructor").select("id_instructor, name").in("id_instructor", instructorIds)
    : { data: [], error: null };
  if (instructorError) throw instructorError;
  const name = new Map(((instructorRows ?? []) as Array<{ id_instructor: string; name: string | null }>).map((i) => [String(i.id_instructor), i.name]));
  return lessons.map((l) => ({ ...l, instructor_name: l.instructor_id ? name.get(String(l.instructor_id)) ?? null : null }));
}

/** The lessons of the visitor's bookings (Schedule rows by booking_id). */
export async function loadSchedule(client: Db, bookingIds: string[]) {
  const { data: lessons, error } = bookingIds.length
    ? await client.from("Schedule").select("booking_id, date, start_time, status, instructor_id").in("booking_id", bookingIds).limit(200)
    : { data: [], error: null };
  if (error) throw error;
  return withInstructorNames(client, (lessons ?? []) as Array<LessonRow & { booking_id: string }>);
}

/** The lessons of a deposit customer's enrollment (Schedule rows by enrollment_id). Ops schedules them after the deposit. */
export async function loadEnrollmentSchedule(client: Db, enrollmentIds: string[]) {
  const { data: lessons, error } = enrollmentIds.length
    ? await client.from("Schedule").select("booking_id, enrollment_id, date, start_time, status, instructor_id").in("enrollment_id", enrollmentIds).limit(200)
    : { data: [], error: null };
  if (error) throw error;
  return withInstructorNames(client, (lessons ?? []) as Array<LessonRow & { enrollment_id: string }>);
}

export async function loadDepositSchedules(client: Db, paidIds: string[]) {
  const { data: dpReceipts, error: receiptError } = paidIds.length
    ? await client.from("funnel_dp_payments").select("shortage_id, enrollment_id, status")
      .in("shortage_id", paidIds).eq("status", "captured")
    : { data: [], error: null };
  if (receiptError) throw receiptError;
  const dpEnrollment = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const receipt of (dpReceipts ?? []) as Array<{ shortage_id?: string | null; enrollment_id?: string | null; status?: string | null }>) {
    const { shortage_id: id, enrollment_id: enrollment } = receipt;
    if (receipt.status !== "captured" || !id || !enrollment || ambiguous.has(id)) continue;
    if (dpEnrollment.has(id) && dpEnrollment.get(id) !== enrollment) {
      dpEnrollment.delete(id);
      ambiguous.add(id);
    } else dpEnrollment.set(id, enrollment);
  }
  const dpLessons = await loadEnrollmentSchedule(client, [...new Set(dpEnrollment.values())]);
  return { dpEnrollment, dpLessons };
}

export async function loadSources(client: Db, lead: Record<string, unknown>, now = new Date()): Promise<DraftSources> {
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
  const directLessons = await loadSchedule(client, bookingIds);
  const paidByEnrollment = new Map<string, string | null>();
  for (const b of bookings) {
    if (!b.payment_enrollment_id || !["confirmed", "payment_completed"].includes(b.status)) continue;
    // If an old enrollment was reused, only an explicit booking_id can tie its lessons to a purchase.
    const prior = paidByEnrollment.get(b.payment_enrollment_id);
    paidByEnrollment.set(b.payment_enrollment_id, prior === undefined || prior === b.id ? b.id : null);
  }
  const enrolledLessons = await loadEnrollmentSchedule(client,
    [...paidByEnrollment].filter(([, bookingId]) => bookingId !== null).map(([enrollmentId]) => enrollmentId));
  // Ops may schedule against the paid enrollment without the original booking ID.
  // Do not borrow a lesson explicitly linked to another booking.
  const lessonsWithInstructor = [...directLessons, ...enrolledLessons.filter(l => !l.booking_id)
    .map(l => ({ ...l, booking_id: paidByEnrollment.get(l.enrollment_id) as string }))];
  if (lessonsWithInstructor.some((lesson) => lesson.status === "pending_payment")) {
    const { data: flow } = await client.from("app_settings").select("value").eq("key", "booking_flow").maybeSingle();
    const holdMs = Number(flow?.value?.hold_minutes) * 60_000;
    for (const booking of bookings) {
      const start = Date.parse(booking.hold_started_at ?? booking.created_at ?? "");
      booking.holdActive = Number.isFinite(start) && start + holdMs > now.getTime();
    }
  }
  const { data: decisions } = bookingIds.length
    ? await client.from("funnel_review_decisions").select("booking_id, decision, reason, decided_at").in("booking_id", bookingIds).order("decided_at", { ascending: false }).limit(20)
    : { data: [] };
  const { data: shortages, error: shortageError } = await client.from("funnel_instructor_shortages").select("id, payment_status, service, licence_type, licence, location_label, latitude, longitude, course_name, course_price, quoted_total, dp_amount, payment_id, created_at, paid_at").or(`lead_id.eq.${leadId},phone_normalized.eq.${phone10}`);
  const { data: priorityHolds, error: priorityError } = await client.from("funnel_priority_holds").select("id, course_id, amount, locality, latitude, longitude, has_four_wheeler_dl, gateway_payment_id, created_at, paid_at").eq("phone_normalized", phone10).in("status", PAID_PRIORITY_STATUSES);
  if (shortageError || priorityError) throw shortageError || priorityError;
  const priorityPayments = await Promise.all((priorityHolds ?? []).map(async (hold: { id: string; course_id: string; amount: number; locality?: string; latitude?: number; longitude?: number; has_four_wheeler_dl?: boolean; gateway_payment_id?: string; created_at: string; paid_at?: string }) => {
    const { data: course } = await client.from("Courses").select("name, price").eq("id", hold.course_id).maybeSingle();
    return { id: hold.id, location_label: hold.locality, latitude: hold.latitude, longitude: hold.longitude, payment_status: "paid", dp_amount: hold.amount, course_name: course?.name, course_price: course?.price, payment_id: hold.gateway_payment_id, licence_type: hold.has_four_wheeler_dl ? "DL" : null, created_at: hold.created_at, paid_at: hold.paid_at };
  }));
  const { data: callbacks, error: callbackError } = await client.from("funnel_callback_requests")
    .select("reason, created_at, updated_at, preferred_time, answers").eq("lead_id", leadId).order("created_at", { ascending: false });
  if (callbackError) throw callbackError;

  // A captured deposit receipt ties the lead to the enrollment that Ops schedules later.
  // Only that enrollment's lessons may name the instructor.
  const paidIds = ((shortages ?? []) as DraftSources["shortages"])
    .filter((s) => PAID_DP_STATUSES.includes(s.payment_status ?? "")).map((s) => s.id);
  const { dpEnrollment, dpLessons } = await loadDepositSchedules(client, paidIds);

  const evs = events;
  let eventCourse: DraftSources["eventCourse"] = null;
  const ce = [...evs].reverse().find((e) => e.event_name === "course_selected");
  // The latest quote the customer saw (course + licence services), recorded on the
  // RTO selection event. Used only when no paid booking/deposit owns the amount.
  const rtoEvent = [...evs].reverse().find((e) => e.event_name === "rto_services_changed");
  const rtoTotal = Number(rtoEvent?.properties?.total);
  const rtoParts = Number(rtoEvent?.properties?.course_price) + Number(rtoEvent?.properties?.rto_total);
  const quotedOffer = Number.isFinite(rtoTotal) && rtoTotal > 0 ? rtoTotal
    : Number.isFinite(rtoParts) && rtoParts > 0 ? rtoParts : null;
  const callbackCourse = callbacks?.[0]?.answers?.booking_context?.courseId;
  const courseId = typeof callbackCourse === "string" ? callbackCourse :
    (typeof ce?.properties?.course_id === "string" ? ce.properties.course_id : "");
  if (courseId) {
    const { data: c } = await client.from("Courses").select("name, total_lessons, price").eq("id", courseId).maybeSingle();
    if (c) {
      // The event is a historical customer-visible price, not payment authority.
      // A paid booking/deposit uses its own saved DB quote instead.
      const offered = ce?.properties?.course_id === courseId ? Number(ce?.properties?.course_price) : 0;
      eventCourse = { id: courseId, name: c.name ?? null, price: offered > 0 && Number.isFinite(offered) ? offered : c.price == null ? null : Number(c.price), lessons: c.total_lessons ?? null };
    }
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
    pickup: await loadPickup(client, leadId),
    events: evs,
    bookings: ((bookings ?? []) as DraftSources["bookings"]).map((booking) => ({
      ...booking,
      paid_at: booking.paid_at ?? evs.find((event) => ["payment_success", "booking_confirmed"].includes(event.event_name) && event.properties?.booking_id === booking.id)?.occurred_at,
    })),
    shortages: [
      ...((shortages ?? []) as Array<{ id: string }>).map((row) => ({ ...row, ...(dpEnrollment.has(row.id) ? { enrollment_id: dpEnrollment.get(row.id) } : {}) })),
      ...priorityPayments,
    ] as DraftSources["shortages"],
    callbacks: (callbacks ?? []) as DraftSources["callbacks"],
    lessons: lessonsWithInstructor,
    dpLessons,
    decisions: (decisions ?? []) as DraftSources["decisions"],
    eventCourse,
    quotedOffer,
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
export async function syncLead(client: Db, lead: Record<string, unknown>, settings: SyncSettings, now: Date, canUpdateCratio = false): Promise<SyncResult> {
  const phone10 = String(lead.phone_normalized);
  const { data: existing, error: existingError } = await client.from("funnel_lead_drafts").select("*").eq("phone10", phone10).maybeSingle();
  if (existingError) throw existingError;
  const src = await loadSources(client, lead, now);
  let draft = buildDraft(src);
  const locked = isPaymentStage(existing?.end_reason);
  if (locked && existing.draft) {
    // Payment amounts and identity stay locked. Refresh only the same purchase's
    // pickup and schedule so a later instructor assignment reaches the CRM.
    const prior = existing.draft;
    const sameBooking = draft.payment.bookingId && draft.payment.bookingId === prior.payment.bookingId;
    const priorDeposit = prior.payment.shortageId ?? prior.tracking?.events?.find((e: { action: string }) => e.action === "Deposit paid")?.details?.reservationId;
    const sameDeposit = draft.payment.shortageId && draft.payment.shortageId === priorDeposit;
    draft = {
      ...prior, v: draft.v, tracking: draft.tracking, ops: sameBooking ? draft.ops : prior.ops,
      payment: sameDeposit ? { ...prior.payment, shortageId: draft.payment.shortageId } : prior.payment,
      ...(sameBooking || sameDeposit ? {
        journey: { ...prior.journey, location: draft.journey.location, coords: draft.journey.coords },
        selections: { ...prior.selections, schedule: draft.selections.schedule },
      } : {}),
    };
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
  const crmDetails = (d?: typeof draft) => [d?.tracking, d?.journey?.location, d?.journey?.coords, d?.selections?.schedule?.instructor];
  const restChanged = existing?.state === "sent" && Boolean(existing.cratio_form_id) &&
    Boolean(existing.end_reason) && stableHash(crmDetails(existing.draft)) !== stableHash(crmDetails(draft));
  const callbackUpgrade = existing?.state === "sent" && decision.endReason === "callback_requested" &&
    (existing.payload?.reason ?? existing.end_reason) !== "callback_requested";
  const acknowledged = history.some(h => h.state === "sent");
  const canReconcile = canUpdateCratio && acknowledged &&
    (existing?.state === "sent" || existing?.state === "unclear" &&
      existing.last_error === "Earlier Cratio delivery exists or is ambiguous; in-place update required");
  const lastRecord = existing?.payload?.record;
  const newInstructor = draft.selections.schedule?.instructor;
  const needsRestUpdate = canReconcile && (
    decision.endReason === "callback_requested" && existing.payload?.reason !== "callback_requested" ||
    isPaymentStage(decision.endReason) && newInstructor &&
      newInstructor !== (lastRecord?.["Instructor Name"] ?? lastRecord?.instructorName)
  );
  const upgrade =
    restChanged || callbackUpgrade || needsRestUpdate || (!!existing && !locked && decision.state === "ready" && !!decision.endReason &&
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
export async function syncDrafts(deps: { client: Db; now?: () => Date; limit?: number; canUpdateCratio?: boolean }): Promise<SyncSummary> {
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
  const { data: drafts } = await client.from("funnel_lead_drafts").select("phone10, state, end_reason, last_activity_at, updated_at, schema_version, cratio_form_id").in("phone10", rows.map((r) => String(r.phone_normalized)));
  type SweepDraft = { phone10: string; state: string; end_reason: string | null; last_activity_at: string | null; updated_at: string; schema_version?: number; cratio_form_id?: string | null };
  const byPhone = new Map<string, SweepDraft>(((drafts ?? []) as SweepDraft[]).map((d) => [d.phone10, d]));
  const quietMs = settings.waitMinutes * 60_000;

  let budget = deps.limit ?? BATCH_SIZE;
  // Ops can assign a teacher without generating a website event. Give new activity
  // priority, then recheck the oldest paid drafts within the existing sweep budget.
  const duePaid: typeof rows = [];
  const pending: typeof rows = [];
  for (const lead of rows) {
    const d = byPhone.get(String(lead.phone_normalized));
    const activity = String(lead.last_activity_at ?? lead.created_at);
    const needs =
      !d ||
      (d.schema_version ?? 0) < DRAFT_VERSION ||
      activity > String(d.last_activity_at ?? "") ||
      (d.state === "draft" && now.getTime() - Date.parse(activity) >= quietMs) ||
      (d.state !== "excluded" && d.state !== "sending" && !isPaymentStage(d.end_reason) && now.getTime() - Date.parse(d.updated_at) >= PAYMENT_RECHECK_MS);
    if (needs) pending.push(lead);
    else if (isPaymentStage(d.end_reason) && (d.state === "ready" || (d.state === "sent" && (d.cratio_form_id || deps.canUpdateCratio)) || (d.state === "unclear" && deps.canUpdateCratio)) &&
      now.getTime() - Date.parse(d.updated_at) >= PAYMENT_RECHECK_MS) duePaid.push(lead);
  }
  const lastChecked = (lead: Record<string, unknown>) => Date.parse(byPhone.get(String(lead.phone_normalized))!.updated_at);
  duePaid.sort((a, b) => lastChecked(a) - lastChecked(b));
  for (const lead of [...pending, ...duePaid]) {
    if (budget <= 0) break;
    summary.considered++;
    budget--;
    try {
      const r = await syncLead(client, lead, settings, now, deps.canUpdateCratio);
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
