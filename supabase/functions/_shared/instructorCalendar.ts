// Shape the same calendar sources shown by Sales/Instructor Management into
// non-travel blocks. Class occupancy is handled separately by Schedule.
export const INSTRUCTOR_CALENDAR_COLUMNS = "unavailability, imported_calendar_events, instructor_leave_request(status, from_date, to_date, all_day, start_time, end_time)";

type Entry = Record<string, unknown>;
const rows = (raw: unknown): Entry[] => Array.isArray(raw) ? raw.filter((v): v is Entry => v != null && typeof v === "object") : [];
const IST_OFFSET = "+05:30";

export function instructorCalendarBlocks(row: Entry): unknown[] {
  const leave = rows(row.instructor_leave_request).filter((entry) => entry.status === "approved").map((entry) => ({
    start_date: entry.from_date, end_date: entry.to_date, range_all_day: entry.all_day,
    range_start_time: entry.start_time ?? "00:00", range_end_time: entry.end_time,
  }));
  const calendar = rows(row.imported_calendar_events).filter((event) => event.status !== "cancelled").map((event) => {
    const start = event.start as { dateTime?: string; date?: string } | undefined;
    const end = event.end as { dateTime?: string; date?: string } | undefined;
    return {
      calendarStart: Date.parse(start?.dateTime ?? `${start?.date}T00:00:00${IST_OFFSET}`),
      calendarEnd: Date.parse(end?.dateTime ?? `${end?.date}T00:00:00${IST_OFFSET}`),
    };
  });
  return [...rows(row.unavailability), ...leave, ...calendar];
}

export function calendarBlockOverlaps(entry: Entry, date: string, start: number, end?: number): boolean {
  const from = Number(entry.calendarStart), to = Number(entry.calendarEnd);
  const midnight = Date.parse(`${date}T00:00:00${IST_OFFSET}`);
  // Match Ops' fail-closed treatment of malformed imported events.
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || !Number.isFinite(midnight)) return true;
  const lessonStart = midnight + start * 60_000;
  return lessonStart < to && (end == null ? lessonStart >= from : from < midnight + end * 60_000);
}
