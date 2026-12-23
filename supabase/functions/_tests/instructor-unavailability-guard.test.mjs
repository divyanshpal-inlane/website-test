import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildInstructorFreeGrid, isTimeUnavailable } from '../_shared/availability.ts';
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

test('a 12:30–13:30 lesson cannot cross a recurring 13:00 date-range block', async () => {
  const date = '2027-02-02';
  const unavailability = [{ start_date: '2027-01-01', end_date: '2027-02-28', range_start_time: '13:00', range_end_time: '23:55' }];
  const instructor = { id: 'instructor', unavailability };
  const db = { from: () => ({ select: () => ({ in: () => ({ data: [{ id_instructor: instructor.id, unavailability }], error: null }) }) }) };
  const grid = buildInstructorFreeGrid({
    instructors: [instructor], learnerArea: 'test', dates: [date],
    slotConfig: { slotStart: '06:00', slotEnd: '20:00', gridMinutes: 30, slotDurationMinutes: 60 },
  }, [instructor]).get(instructor.id).get(date);
  assert.equal(isTimeUnavailable(unavailability, date, 'tuesday', 750), false, 'checking only 12:30 misses the block');
  assert.ok(!grid.includes(750), 'do not offer 12:30–13:30');
  assert.ok(grid.includes(720), '12:00–13:00 may touch the block');
  await assert.rejects(assertInstructorLessonsAvailable(db, [{ ...lesson, date, start_time: '12:30', end_time: '13:30' }]), { code: 'slot_conflict' });
  await assertInstructorLessonsAvailable(db, [{ ...lesson, date, start_time: '12:00', end_time: '13:00' }]);
});

test('rescheduling checks the saved duration and refreshes the calendar before moving a lesson', () => {
  const source = readFileSync(new URL('../change-booking-slot/index.ts', import.meta.url), 'utf8');
  assert.match(source, /const duration = toMinutes\(String\(scheduleRow\.end_time\)\) - toMinutes\(String\(scheduleRow\.start_time\)\)/);
  assert.match(source, /slotDurationMinutes: duration/);
  assert.match(source, /await assertInstructorLessonsAvailable\(client, \[\{[\s\S]*?end_time: minutesToTime\(newStartMinute \+ duration\)[\s\S]*?\}\]\);\s*const \{ data: rpcResult, error: rpcError \} = await client\.rpc\("change_booking_slot"/);
});

test('missing instructor data cannot approve a lesson', async () => {
  const db = { from: () => ({ select: () => ({ in: () => ({ data: [], error: null }) }) }) };
  await assert.rejects(assertInstructorLessonsAvailable(db, [lesson], 'Reschedule first'), { code: 'slot_conflict' });
});
