// Database side of the shortage record (funnel_instructor_shortages). Used by the two places a shortage is detected
// (check-location-serviceability and get-booking-slots) and by the DP handler.
//
// recordShortage is idempotent: a retry of the same request refreshes the open record instead of adding a second one,
// and it NEVER throws, because recording a shortage must not break the booking step that detected it.

import { deriveHashedClientEventId, emitServerEvent } from "./funnelEvents.ts";
import { SAME_PLACE_METRES, distanceMetres, shortageFingerprint, type ShortageReason } from "./dpFlow.ts";
import { isUuid } from "./slotHolds.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

/** Open records one session may hold at once (a guard against a script walking random coordinates). */
export const MAX_OPEN_PER_SESSION = 20;

export interface RecordShortageInput {
  client: Db;
  sessionId: unknown;
  reason: ShortageReason;
  dpAmount: number;
  userAgent?: string | null;
  location?: { label?: string | null; areaId?: string | null; areaName?: string | null; latitude?: number | null; longitude?: number | null };
  zoneCheck?: Record<string, unknown> | null;
  algorithmFlag?: string | null;
  algorithmResult?: Record<string, unknown> | null;
  course?: { id: string; name: string | null; price: number | null; lessons: number | null } | null;
  availability?: Record<string, unknown> | null;
  licence?: Record<string, unknown> | null;
  eligibleInstructorCount?: number | null;
  instructors?: Array<{ id: string; name: string | null }> | null;
}

export interface RecordedShortage {
  id: string;
  created: boolean;
}

/** The lead this session has captured, or null. Never throws (unlike resolveSessionLead). */
export async function sessionLeadId(client: Db, sessionId: string): Promise<string | null> {
  try {
    const { data } = await client.from("lead_sessions").select("lead_id").eq("client_session_id", sessionId).maybeSingle();
    const id = (data as { lead_id?: string | null } | null)?.lead_id ?? null;
    return id && isUuid(id) ? id : null;
  } catch {
    return null;
  }
}

async function contactFor(client: Db, leadId: string | null) {
  if (!leadId) return {};
  try {
    const { data } = await client.from("funnel_leads").select("name, email, phone_normalized").eq("id", leadId).maybeSingle();
    if (!data) return {};
    return { contact_name: data.name ?? null, contact_email: data.email ?? null, phone_normalized: data.phone_normalized ?? null };
  } catch {
    return {};
  }
}

const round6 = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);

export async function recordShortage(i: RecordShortageInput): Promise<RecordedShortage | null> {
  try {
    if (!isUuid(i.sessionId)) return null;
    const sessionId = String(i.sessionId);
    const client = i.client;
    const fingerprint = shortageFingerprint(i.reason, {
      latitude: i.location?.latitude ?? null,
      longitude: i.location?.longitude ?? null,
      courseId: i.course?.id ?? null,
    });
    const leadId = await sessionLeadId(client, sessionId);
    const contact = await contactFor(client, leadId);
    const now = new Date().toISOString();

    const fields = {
      lead_id: leadId,
      ...contact,
      algorithm_flag: i.algorithmFlag ?? null,
      algorithm_result: i.algorithmResult ?? null,
      location_label: i.location?.label ?? null,
      area_id: i.location?.areaId ?? null,
      area_name: i.location?.areaName ?? null,
      latitude: round6(i.location?.latitude),
      longitude: round6(i.location?.longitude),
      zone_check: i.zoneCheck ?? null,
      course_id: i.course?.id ?? null,
      course_name: i.course?.name ?? null,
      course_price: i.course?.price ?? null,
      course_lessons: i.course?.lessons ?? null,
      availability_requirements: i.availability ?? null,
      licence: i.licence ?? null,
      eligible_instructor_count: i.eligibleInstructorCount ?? null,
      instructors: i.instructors ?? null,
    };

    const findOpen = async () => {
      const { data } = await client
        .from("funnel_instructor_shortages")
        .select("id, occurrences, lead_id")
        .eq("client_session_id", sessionId)
        .eq("shortage_reason", i.reason)
        .eq("request_fingerprint", fingerprint)
        .eq("status", "open")
        .maybeSingle();
      return data as { id: string; occurrences: number; lead_id: string | null } | null;
    };

    const refresh = async (open: { id: string; occurrences: number }) => {
      // The latest details win, but a field we do not have this time never erases one we already had.
      const patch: Record<string, unknown> = { last_seen_at: now, updated_at: now, occurrences: (open.occurrences ?? 1) + 1 };
      for (const [k, v] of Object.entries(fields)) if (v !== null && v !== undefined) patch[k] = v;
      await client.from("funnel_instructor_shortages").update(patch).eq("id", open.id);
      return { id: open.id, created: false };
    };

    let existing = await findOpen();
    // The fingerprint rounds coordinates, so two nearby pins can land in different buckets. An open record for the
    // same session within SAME_PLACE_METRES is the same place: refresh it instead of adding a near-duplicate.
    if (!existing && i.reason === "NO_ACTIVE_INSTRUCTOR" && typeof i.location?.latitude === "number" && typeof i.location?.longitude === "number") {
      const { data: near } = await client
        .from("funnel_instructor_shortages")
        .select("id, occurrences, lead_id, latitude, longitude")
        .eq("client_session_id", sessionId)
        .eq("shortage_reason", i.reason)
        .eq("status", "open");
      const hit = ((near ?? []) as Array<{ id: string; occurrences: number; lead_id: string | null; latitude: number | null; longitude: number | null }>).find(
        (r) => r.latitude != null && r.longitude != null && distanceMetres(Number(r.latitude), Number(r.longitude), i.location!.latitude!, i.location!.longitude!) <= SAME_PLACE_METRES,
      );
      if (hit) existing = hit;
    }
    if (existing) return await refresh(existing);

    const { data: openRows } = await client
      .from("funnel_instructor_shortages")
      .select("id")
      .eq("client_session_id", sessionId)
      .eq("status", "open")
      .limit(MAX_OPEN_PER_SESSION + 1);
    if (Array.isArray(openRows) && openRows.length >= MAX_OPEN_PER_SESSION) return null;

    const { data: created, error } = await client
      .from("funnel_instructor_shortages")
      .insert({
        client_session_id: sessionId,
        shortage_reason: i.reason,
        request_fingerprint: fingerprint,
        dp_amount: i.dpAmount,
        ...fields,
      })
      .select("id")
      .single();
    if (error) {
      // Two requests raced to create the same record: the other one won, refresh it.
      if ((error as { code?: string }).code === "23505") {
        const again = await findOpen();
        return again ? await refresh(again) : null;
      }
      throw error;
    }
    const id = String(created.id);

    // The funnel's own supply-gap event (server-only), once per record.
    try {
      await emitServerEvent(client, {
        eventName: "supply_gap_logged",
        clientSessionId: sessionId,
        leadId,
        occurredAt: now,
        properties: {
          area_id: i.location?.areaId ?? null,
          course_id: i.course?.id ?? null,
          cause: i.reason === "NO_ACTIVE_INSTRUCTOR" ? "no_active_instructor" : "course_assignment_failed",
          supply_kind: i.reason === "NO_ACTIVE_INSTRUCTOR" ? "no_instructor" : "assignment_failed",
          failure_reason: i.algorithmFlag ?? i.reason,
          eligible_instructor_count: i.eligibleInstructorCount ?? null,
        },
        clientEventId: await deriveHashedClientEventId("shortage", id),
        userAgent: i.userAgent ?? null,
      });
    } catch (e) {
      console.error("dpStore: shortage_event_failed", e instanceof Error ? e.message : e);
    }
    return { id, created: true };
  } catch (e) {
    console.error("dpStore: record_shortage_failed", e instanceof Error ? e.message : e);
    return null;
  }
}
