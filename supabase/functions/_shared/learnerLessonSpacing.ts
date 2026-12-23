// Website learner-preference booking: at most one empty calendar day between lessons.
export const MAX_LEARNER_LESSON_DAY_DISTANCE = 2;

export function learnerLessonDatesFit(dates: readonly string[]): boolean {
  return learnerLessonDaysFit(dates.map(date => Date.parse(`${date}T00:00:00Z`) / 86_400_000));
}

export function learnerLessonDaysFit(days: readonly number[]): boolean {
  const sorted = [...days].sort((a, b) => a - b);
  return sorted.every((day, i) => Number.isInteger(day) && (i === 0 ||
    (day > sorted[i - 1] && day - sorted[i - 1] <= MAX_LEARNER_LESSON_DAY_DISTANCE)));
}
