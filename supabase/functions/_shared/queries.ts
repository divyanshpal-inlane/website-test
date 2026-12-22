// Shared data-access helpers for the booking edge functions.
//
// The unbounded window fetch is paginated (offset/range) so occupancy is never
// silently truncated by the PostgREST row cap. Deterministic `order("id")` keeps
// every invocation reading the SAME row set in the SAME order.

import { INSTRUCTOR_CALENDAR_COLUMNS } from "./instructorCalendar.ts";
import { normalizeZoneRings, type ServiceZone } from "./serviceability.ts";

export interface ScheduleWindowRow {
  id: number;
  instructor_id: string;
  date: string;
  start_time: string;
  end_time: string;
  status: string;
  booking_id?: string | null;
  booking?: { created_at?: string; hold_started_at?: string | null } | null;
}

const PAGE_SIZE = 1000;

/**
 * Every live Schedule row in the window, paged.
 *
 * `instructorIds` (optional) limits the rows to those instructors. The availability
 * engine only ever reads blocks of the instructors it is given, so a caller that
 * already knows its eligible instructors can skip every other instructor's rows
 * (about 3,400 rows over 4 pages for all instructors, against a few hundred).
 * Omitted or empty = all instructors, exactly as before.
 */
export async function fetchAllScheduleWindow(
  client: any,
  dateFrom: string,
  dateTo: string,
  instructorIds?: string[] | null,
): Promise<ScheduleWindowRow[]> {
  const rows: ScheduleWindowRow[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = client
      .from("Schedule")
      .select("id, instructor_id, date, start_time, end_time, status, booking_id, booking:booking_id(created_at, hold_started_at)")
      .not("status", "in", "(cancelled,rejected)")
      .gte("date", dateFrom)
      .lte("date", dateTo);
    if (instructorIds && instructorIds.length > 0) query = query.in("instructor_id", instructorIds);
    const { data, error } = await query
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    // A booking whose hold was extended while its customer pays: every reader sees the window start as the extension (so other
    // customers keep seeing those times as held until the extended hold really ends).
    for (const r of (data ?? []) as ScheduleWindowRow[]) {
      if (r.booking && r.booking.hold_started_at) r.booking = { created_at: r.booking.hold_started_at };
    }
    rows.push(...((data ?? []) as ScheduleWindowRow[]));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Driving-zone polygons from `instructor_service_zones`, as stored.
 *
 * Column names must match the live table: `coordinates` (JSONB ring) and
 * `raw_name`. An earlier revision read `geometry`/`source_name`, which do not
 * exist in this schema — PostgREST rejected the whole select, so every
 * location-mode call (check-location-serviceability, get-booking-slots,
 * create-booking) failed rather than degrading.
 *
 * `kind = 'polygon'` is enforced here because only polygons can contain a
 * point; `kind = 'point'` rows exist in the schema but carry no area and are
 * ignored. There is no radius fallback: an instructor without a polygon is
 * never serviceable.
 *
 * Rough zones are filtered OUT in JS, not with `.eq("is_rough", false)`:
 * `is_rough` is NULL on rows written before that column existed, and a SQL
 * equality would silently drop those verified zones. This mirrors the admin
 * app's `is_rough === true` test exactly. A rough polygon is a provisional
 * onboarding boundary, so letting one drive serviceability would auto-match
 * real customers to an instructor Ops never confirmed.
 */
export async function fetchServiceZones(client: any): Promise<ServiceZone[]> {
  const { data, error } = await client
    .from("instructor_service_zones")
    .select("instructor_id,kind,coordinates,raw_name,is_rough")
    .eq("kind", "polygon");
  if (error) throw error;

  const out: ServiceZone[] = [];
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    if (r.is_rough === true) continue;
    const rings = normalizeZoneRings(r.coordinates);
    if (rings.length === 0) continue;
    out.push({
      instructorId: String(r.instructor_id),
      sourceName: r.raw_name == null ? undefined : String(r.raw_name),
      rings,
    });
  }
  return out;
}

/** Active service areas (id, name) for location -> area resolution. */
export async function fetchActiveAreas(client: any): Promise<Array<{ id: string; name: string }>> {
  const { data, error } = await client
    .from("Serviceable_Areas")
    .select("id, name")
    .eq("active", true);
  if (error) throw error;
  return ((data ?? []) as Array<{ id: string; name: string }>);
}

// ---------------------------------------------------------------------------
// Instructor roster
// ---------------------------------------------------------------------------

/**
 * Every column the booking engine reads off an Instructor row. Kept in ONE
 * place so the roster can never drift between the functions that read it
 * (a missing column makes PostgREST reject the WHOLE select - see the note
 * above `fetchAllScheduleWindow`).
 *
 * `gender` is nullable free text; anything other than "female" is treated as
 * not female by `isFemale()` in availability.ts.
 */
export const INSTRUCTOR_ROSTER_COLUMNS =
  `id_instructor, name, areas, radius, latitude, longitude, gender, status, enabled, ${INSTRUCTOR_CALENDAR_COLUMNS}`;

/**
 * Load the schedulable instructor roster.
 *
 * IMPORTANT: supabase-js does NOT throw on a PostgREST error - it resolves to
 * `{ data: null, error }`. A failed select therefore used to look EXACTLY like
 * "this area has no instructors", which surfaced as a bogus
 * `location_not_serviceable` (422) for every caller instead of an honest
 * server error. Every roster read goes through this helper so the failure can
 * never be silent again.
 */
export async function fetchInstructorRoster(
  client: any,
): Promise<Array<Record<string, unknown>>> {
  const { data, error } = await client
    .from("Instructor")
    .select(INSTRUCTOR_ROSTER_COLUMNS)
    .or("enabled.is.null,enabled.eq.true")
    .or("status.is.null,status.eq.active");
  if (error) throw error;
  return ((data ?? []) as Array<Record<string, unknown>>);
}

/**
 * Load a single instructor by id. Returns null only when the row genuinely
 * does not exist - a failed query throws instead of masquerading as
 * "instructor not found".
 */
export async function fetchInstructorById(
  client: any,
  instructorId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await client
    .from("Instructor")
    .select(INSTRUCTOR_ROSTER_COLUMNS)
    .eq("id_instructor", instructorId)
    .maybeSingle();
  if (error) throw error;
  return (data as Record<string, unknown> | null) ?? null;
}