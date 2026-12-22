import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertInstructorLessonsAvailable } from '../_shared/instructorUnavailabilityGuard.ts';

const lesson = { instructor_id: 'instructor', date: '2027-01-02', start_time: '13:30:00', end_time: '14:30:00' };

test('a new calendar block prevents reserving or approving an earlier plan', async () => {
  let unavailability = [];
  const db = { from(table) {
    assert.equal(table, 'Instructor');
    return { select: () => ({ in(key, ids) {
      assert.equal(key, 'id_instructor');
      assert.deepEqual(ids, ['instructor']);
      return { data: [{ id_instructor: 'instructor', unavailability }], error: null };
    } }) };
  } };
  await assertInstructorLessonsAvailable(db, [lesson], 'Reschedule first');
  unavailability = [{ booked_date: lesson.date, booked_start_time: '14:00', booked_end_time: '15:00' }];
  await assert.rejects(assertInstructorLessonsAvailable(db, [lesson], 'Reschedule first'), { code: 'slot_conflict' });
  await assertInstructorLessonsAvailable(db, [{ ...lesson, start_time: '15:00', end_time: '16:00' }], 'Reschedule first');
});

test('missing instructor data cannot approve a lesson', async () => {
  const db = { from: () => ({ select: () => ({ in: () => ({ data: [], error: null }) }) }) };
  await assert.rejects(assertInstructorLessonsAvailable(db, [lesson], 'Reschedule first'), { code: 'slot_conflict' });
});
