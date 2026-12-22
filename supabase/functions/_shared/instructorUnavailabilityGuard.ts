import { INSTRUCTOR_CALENDAR_COLUMNS, instructorCalendarBlocks } from "./instructorCalendar.ts";
import { isInstructorActive, isTimeUnavailable } from "./availability.ts";
import { BookingError } from "./errors.ts";
import { dateToWeekdayLower, timeToMinutes } from "./validation.ts";

export const INSTRUCTOR_UNAVAILABLE_MESSAGE = "Your instructor is no longer available for one of these lessons. Please pick a new schedule.";

export type InstructorLesson = { instructor_id: string; date: string; start_time: string; end_time: string };

/** Re-read unavailability for the exact lessons, including those from an earlier hold. */
export async function assertInstructorLessonsAvailable(db: any, lessons: InstructorLesson[], message = INSTRUCTOR_UNAVAILABLE_MESSAGE) {
  if (!lessons.length) return;
  const ids = [...new Set(lessons.map((lesson) => lesson.instructor_id))];
  const { data, error } = await db.from("Instructor")
    .select(`id_instructor, enabled, status, ${INSTRUCTOR_CALENDAR_COLUMNS}`).in("id_instructor", ids);
  if (error) throw error;
  const entries = new Map<string, unknown[]>();
  for (const row of data ?? []) {
    const id = String(row.id_instructor);
    if (isInstructorActive({ id, enabled: row.enabled, status: row.status })) entries.set(id, instructorCalendarBlocks(row));
  }
  for (const lesson of lessons) {
    const start = timeToMinutes(lesson.start_time);
    const end = timeToMinutes(lesson.end_time);
    if (!entries.has(lesson.instructor_id) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
      isTimeUnavailable(entries.get(lesson.instructor_id), lesson.date, dateToWeekdayLower(lesson.date), start, end)) {
      throw new BookingError(409, "slot_conflict", message);
    }
  }
}

/** A payment or confirmation may be attempted after the instructor edited their calendar. */
export async function assertPendingBookingLessonsAvailable(db: any, bookingId: string, message?: string) {
  const { data, error } = await db.from("Schedule")
    .select("instructor_id, date, start_time, end_time")
    .eq("booking_id", bookingId).eq("status", "pending_payment");
  if (error) throw error;
  await assertInstructorLessonsAvailable(db, data ?? [], message);
}
