import { isTimeUnavailable } from "./availability.ts";
import { BookingError } from "./errors.ts";
import { dateToWeekdayLower, timeToMinutes } from "./validation.ts";

export type InstructorLesson = { instructor_id: string; date: string; start_time: string; end_time: string };

/** Re-read unavailability for the exact lessons, including those from an earlier hold. */
export async function assertInstructorLessonsAvailable(db: any, lessons: InstructorLesson[], message: string) {
  if (!lessons.length) return;
  const ids = [...new Set(lessons.map((lesson) => lesson.instructor_id))];
  const { data, error } = await db.from("Instructor").select("id_instructor, unavailability").in("id_instructor", ids);
  if (error) throw error;
  const entries = new Map<string, unknown[] | null>((data ?? []).map((row: { id_instructor: string; unavailability: unknown[] | null }) => [String(row.id_instructor), row.unavailability]));
  for (const lesson of lessons) {
    const start = timeToMinutes(lesson.start_time);
    const end = timeToMinutes(lesson.end_time);
    if (!entries.has(lesson.instructor_id) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
      isTimeUnavailable(entries.get(lesson.instructor_id), lesson.date, dateToWeekdayLower(lesson.date), start, end)) {
      throw new BookingError(409, "slot_conflict", message);
    }
  }
}
