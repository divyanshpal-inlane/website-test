// A visitor who gave their details at the start of the funnel but did not pay or buy anything.
//
// After a quiet period (default 30 minutes) the lead is sent ONCE to Cratio through the webhook, with additional notes
// saying so and what they did. A visitor who pays (a booking or the down payment) is never sent from here. Leads
// created before `funnel_abandon.enabled_from` are never touched, so switching this on does not replay old leads.

import { hasFunnelRestCredentials } from "./cratioFunnelRest.ts";
import { findFunnelPurchase } from "./funnelPurchase.ts";
import { cratioCourseOption } from "./cratioCourseOption.ts";
import { loadPickup, pinFields } from "./cratioPickup.ts";
import { cratioHeaders } from "./cratioWebhook.ts";
export interface AbandonSettings {
  enabled: boolean;
  waitMinutes: number;
  enabledFrom: string | null;
  cratioEnabled: boolean;
}

export const DEFAULT_WAIT_MINUTES = 30;
export const MIN_WAIT_MINUTES = 5;
export const MAX_WAIT_MINUTES = 24 * 60;
export const MAX_ATTEMPTS = 3;
export const BATCH_SIZE = 20;

export function readAbandonSettings(raw: unknown): AbandonSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const wait = Number(v.wait_minutes);
  const from = typeof v.enabled_from === "string" && Number.isFinite(Date.parse(v.enabled_from)) ? new Date(v.enabled_from).toISOString() : null;
  return {
    enabled: v.enabled === true && from !== null, // without a start time nothing is ever sent
    waitMinutes: Number.isInteger(wait) && wait >= MIN_WAIT_MINUTES && wait <= MAX_WAIT_MINUTES ? wait : DEFAULT_WAIT_MINUTES,
    enabledFrom: from,
    cratioEnabled: v.cratio_enabled === true,
  };
}

export interface EventRow {
  event_name: string;
  occurred_at: string;
  page_path?: string | null;
  properties?: Record<string, unknown> | null;
}

export interface AbandonContext {
  name: string;
  email: string;
  phone10: string;
  firstSeenIso: string;
  lastSeenIso: string;
  events: EventRow[];
  courseName: string | null;
  courseLessons: number | null;
  coursePrice: number | null;
  locationLabel: string | null;
  utm: { source?: string | null; medium?: string | null; campaign?: string | null; content?: string | null; term?: string | null; gclid?: string | null };
}

/** "29 Nov 2026 14:41 IST". */
export function formatIst(iso: string): string {
  const d = new Date(iso);
  const ist = new Date((Number.isFinite(d.getTime()) ? d.getTime() : 0) + 330 * 60_000);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][ist.getUTCMonth()];
  return `${ist.getUTCDate()} ${mon} ${ist.getUTCFullYear()} ${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")} IST`;
}

const PAGE_LABELS: Array<[RegExp, string]> = [
  [/^\/book\/review/, "review and payment"],
  [/^\/book\/schedule/, "schedule / slots"],
  [/^\/book\/?$/, "plan selection"],
  [/^\/$/, "home page"],
];

function pageLabel(path: string): string {
  for (const [re, label] of PAGE_LABELS) if (re.test(path)) return label;
  return path;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** What the visitor did, in plain words, from their funnel events. Never claims more than the events show. */
export function summariseJourney(events: EventRow[]): { steps: string[]; lastPage: string | null; dpOffered: boolean; lastEvent: string | null } {
  const names = new Set(events.map((e) => e.event_name));
  const steps: string[] = [];
  const pages: string[] = [];
  for (const e of events) {
    if (e.event_name === "page_viewed") {
      const p = str(e.page_path) || str(e.properties?.page_path);
      if (p && pages[pages.length - 1] !== p) pages.push(p);
    }
  }
  if (names.has("location_entered")) steps.push("entered a location");
  if (names.has("dl_status_selected")) steps.push("answered the 4-wheeler licence question");
  if (names.has("course_selected")) steps.push("chose a course");
  if (names.has("slots_viewed")) steps.push("viewed lesson slots");
  if (names.has("slot_selected")) steps.push("picked slots");
  if (names.has("plan_page_viewed")) steps.push("viewed the plan page");
  if (names.has("payment_option_selected") || names.has("payment_initiated")) steps.push("started the payment step");
  if (names.has("payment_failed")) steps.push("had a failed payment");
  const dpOffered = names.has("supply_gap_logged") || names.has("priority_hold_offer_viewed") || names.has("priority_hold_initiated");
  if (names.has("priority_hold_declined")) steps.push("declined the down payment");
  else if (dpOffered) steps.push("was offered the down payment but did not pay");
  const last = pages.length ? pages[pages.length - 1] : null;
  const sorted = [...events].sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
  return { steps, lastPage: last ? pageLabel(last) : null, dpOffered, lastEvent: sorted.length ? sorted[sorted.length - 1].event_name : null };
}

/** The additional note. One line (the CRM mangles line breaks and apostrophes), plain words. */
export function buildAbandonedNote(c: AbandonContext): string {
  const j = summariseJourney(c.events);
  const parts: string[] = [
    "WEBSITE FUNNEL - DID NOT PAY / BUY ANYTHING",
    `User came to the funnel and gave details but did not pay or buy anything`,
    `First seen ${formatIst(c.firstSeenIso)}`,
    `Last active ${formatIst(c.lastSeenIso)}`,
  ];
  if (j.lastPage) parts.push(`Last page: ${j.lastPage}`);
  if (j.steps.length) parts.push(`They ${j.steps.join(", ")}`);
  else parts.push("They had not chosen anything yet");
  if (c.locationLabel) parts.push(`Location: ${c.locationLabel}`);
  if (c.courseName) {
    const bits = [c.courseName, c.courseLessons != null ? `${c.courseLessons} lessons` : "", c.coursePrice != null ? `Rs ${Math.round(c.coursePrice).toLocaleString("en-IN")}` : ""].filter(Boolean);
    parts.push(`Course looked at: ${bits.join(" - ")}`);
  }
  const utm = [c.utm.source, c.utm.medium, c.utm.campaign].filter(Boolean).join(" / ");
  if (utm) parts.push(`Came from: ${utm}`);
  return parts.join(" | ").replace(/['"`\u2018\u2019\u201C\u201D]+/g, "").replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 1500);
}

export const ABANDONED_FOLLOW_UP = "FUNNEL VISITOR - NO PAYMENT - CALL TO HELP THEM BOOK";

/** The flat webhook payload. Empty values are omitted. No lead stage is sent: the CRM applies its own default. */
export function buildAbandonedPayload(c: AbandonContext, keys: Record<string, string | null> = {}): Record<string, string> {
  const j = summariseJourney(c.events);
  const lastAnswer = [...c.events].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)).findLast((event) => event.event_name === "dl_status_selected");
  const licence = /^4W_(dl|ll|none)$/.exec(str(lastAnswer?.properties?.dl_status))?.[1];
  const values: Record<string, string> = {
    name: c.name,
    email: c.email,
    phone: `91${c.phone10}`,
    // The shape the existing, working Cratio webhooks take (see buildCratioPayload in leadAttribution.ts).
    locality: c.locationLabel ?? "",
    adName: "Website Funnel - Not Paid",
    serviceInterest: c.courseName ?? "Driving course",
    leadSource: "Website",
    source: "Website",
    leadDate: c.firstSeenIso,
    additionalNotes: buildAbandonedNote(c),
    nextFollowUpNotes: ABANDONED_FOLLOW_UP,
    customerLocation: c.locationLabel ?? "",
    courseApplicable: cratioCourseOption(c.courseName, licence),
    courseTenure: c.courseLessons != null ? `${c.courseLessons} Hours` : "",
    courseFee: c.coursePrice != null ? String(Math.round(c.coursePrice)) : "",
    priceOffered: c.coursePrice != null ? String(Math.round(c.coursePrice)) : "",
    campaignName: c.utm.campaign ?? "",
    campaignContent: c.utm.content ?? "",
    medium: c.utm.medium ?? "",
    clickId: c.utm.gclid ?? "",
    funnelStatus: "not_paid",
    lastPage: j.lastPage ?? "",
  };
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(values)) {
    const key = field in keys ? keys[field] : field;
    if (key === null || key === undefined || value === "") continue;
    out[key] = value;
  }
  if (c.utm.source) out["utm_source"] = c.utm.source;
  if (c.utm.medium) out["utm_medium"] = c.utm.medium;
  if (c.utm.campaign) out["utm_campaign"] = c.utm.campaign;
  return out;
}

// ───────────────────────── the job ─────────────────────────

// deno-lint-ignore no-explicit-any
type Db = any;
export interface AbandonDeps {
  client: Db;
  fetchFn: typeof fetch;
  env: (name: string) => string;
  now?: () => Date;
  limit?: number;
}

export interface AbandonSummary {
  considered: number;
  sent: number;
  failed: number;
  skipped: number;
  disabled?: string;
}

export async function processAbandonedLeads(deps: AbandonDeps): Promise<AbandonSummary> {
  const { client } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const summary: AbandonSummary = { considered: 0, sent: 0, failed: 0, skipped: 0 };

  const { data: setting } = await client.from("app_settings").select("value").eq("key", "funnel_abandon").maybeSingle();
  const settings = readAbandonSettings(setting?.value);
  if (!settings.enabled) return { ...summary, disabled: "off" };
  if (hasFunnelRestCredentials(deps.env)) return { ...summary, disabled: "rest_draft_delivery" };
  if (!settings.cratioEnabled) return { ...summary, disabled: "cratio_off" };
  const url = deps.env("CRATIO_DP_WEBHOOK_URL") || deps.env("CRATIO_WEBHOOK_URL") || deps.env("VITE_CRATIO_WEBHOOK_URL");
  if (!url) return { ...summary, disabled: "no_webhook" };

  const quietBefore = new Date(now.getTime() - settings.waitMinutes * 60_000).toISOString();
  const { data: candidates, error } = await client
    .from("funnel_leads")
    .select("id, name, email, phone_normalized, created_at, last_activity_at, lead_state, locality, utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid, abandoned_cratio_status, abandoned_cratio_attempts")
    .eq("lead_source", "funnel_entry") // only visitors who gave details at the funnel entry (older leads reach Cratio their own way)
    .gte("created_at", settings.enabledFrom)
    .lte("last_activity_at", quietBefore)
    .neq("lead_state", "converted")
    .or("abandoned_cratio_status.is.null,abandoned_cratio_status.eq.failed")
    .order("last_activity_at", { ascending: true })
    .limit(deps.limit ?? BATCH_SIZE);
  if (error) throw error;

  for (const lead of (candidates ?? []) as Array<Record<string, unknown>>) {
    summary.considered++;
    const id = String(lead.id);
    const attempts = Number(lead.abandoned_cratio_attempts ?? 0);
    if (attempts >= MAX_ATTEMPTS || !lead.phone_normalized) {
      summary.skipped++;
      continue;
    }

    // Anyone who paid is not an abandoned lead: a captured payment event, a paid down payment, a converted lead.
    const { data: events } = await client
      .from("lead_events")
      .select("event_name, occurred_at, page_path, properties")
      .eq("lead_id", id)
      .order("occurred_at", { ascending: true })
      .limit(500);
    const evs = (events ?? []) as EventRow[];
    const paidEvent = evs.some((e) => ["payment_success", "booking_confirmed", "priority_hold_paid"].includes(e.event_name));
    const { data: paidDp } = await client.from("funnel_instructor_shortages").select("id").eq("lead_id", id).eq("payment_status", "paid").limit(1);
    const lastLicence = evs.filter((e) => e.event_name === "dl_status_selected").at(-1);
    if (lastLicence?.properties?.dl_status === "4W_none" || paidEvent || (paidDp && paidDp.length > 0) || await findFunnelPurchase(client, lead.phone_normalized)) {
      summary.skipped++;
      continue;
    }

    // Claim: one runner only. A concurrent run, or a lead already sent, finds the claim taken and does nothing.
    // (PostgREST rejects an or() filter on UPDATE, so the current status is matched exactly.)
    const base = client.from("funnel_leads").update({ abandoned_cratio_status: "pending", abandoned_cratio_attempts: attempts + 1 }).eq("id", id);
    const { data: claimed, error: claimError } = await (lead.abandoned_cratio_status == null
      ? base.is("abandoned_cratio_status", null)
      : base.eq("abandoned_cratio_status", String(lead.abandoned_cratio_status))
    ).select("id");
    if (claimError || !claimed || claimed.length === 0) {
      summary.skipped++;
      continue;
    }

    try {
      const courseEvent = [...evs].reverse().find((e) => e.event_name === "course_selected");
      const courseId = str(courseEvent?.properties?.course_id);
      let course: { name: string | null; lessons: number | null; price: number | null } = { name: null, lessons: null, price: null };
      if (courseId) {
        const { data: c } = await client.from("Courses").select("name, total_lessons, price").eq("id", courseId).maybeSingle();
        if (c) course = { name: c.name ?? null, lessons: c.total_lessons ?? null, price: c.price == null ? null : Number(c.price) };
      }
      const locEvent = [...evs].reverse().find((e) => e.event_name === "location_entered");
      const pickup = await loadPickup(client, id);
      const location = pickup?.label || str(locEvent?.properties?.locality) || str(locEvent?.properties?.area_name) || str(lead.locality) || null;
      const ctx: AbandonContext = {
        name: str(lead.name),
        email: str(lead.email),
        phone10: String(lead.phone_normalized),
        firstSeenIso: String(lead.created_at),
        lastSeenIso: String(lead.last_activity_at ?? lead.created_at),
        events: evs,
        courseName: course.name,
        courseLessons: course.lessons,
        coursePrice: course.price,
        locationLabel: location,
        utm: { source: str(lead.utm_source) || null, medium: str(lead.utm_medium) || null, campaign: str(lead.utm_campaign) || null, content: str(lead.utm_content) || null, term: str(lead.utm_term) || null, gclid: str(lead.gclid) || null },
      };
      const payload = { ...buildAbandonedPayload(ctx), ...pinFields(pickup) };

      let ok = false;
      let status = 0;
      let bodyText = "";
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await deps.fetchFn(url, { method: "POST", headers: cratioHeaders(url, deps.env), body: JSON.stringify(payload), signal: controller.signal });
        clearTimeout(timer);
        status = res.status;
        ok = res.status >= 200 && res.status < 300;
        try {
          bodyText = (await res.text()).slice(0, 1000);
        } catch {
          bodyText = "";
        }
      } catch (e) {
        console.error("abandoned: cratio_post_failed", e instanceof Error ? e.message : e);
      }
      await client
        .from("funnel_leads")
        .update({ abandoned_cratio_status: ok ? "sent" : "failed", abandoned_cratio_at: ok ? now.toISOString() : null, abandoned_cratio_response: { httpStatus: status, body: bodyText } })
        .eq("id", id);
      if (ok) summary.sent++;
      else summary.failed++;
    } catch (e) {
      console.error("abandoned: lead_failed", e instanceof Error ? e.message : e);
      await client.from("funnel_leads").update({ abandoned_cratio_status: "failed" }).eq("id", id);
      summary.failed++;
    }
  }
  return summary;
}
