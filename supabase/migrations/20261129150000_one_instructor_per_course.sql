-- One instructor per learner per course (funnel reservations).
--
-- Replaces public.reserve_booking_slots with the SAME body plus three additions (marked 1b, 4b, 5):
--   1b  an advisory lock per (learner, course), so concurrent reservations are decided one at a time;
--   4b  refuse the reservation (error 'already_assigned', nothing written) when the learner already has a paid,
--       confirmed or active lesson for this course with a DIFFERENT instructor;
--   5   after a successful reservation, release the same learner's earlier UNPAID reservation (pending_payment)
--       for this course that used a different instructor, and mark its booking 'abandoned'.
-- Same signature, same grants, same return shape (one new error code). confirm_booking_slots is NOT changed: a
-- second instructor can never reach payment because it can never be reserved while another one is live.
--
-- Roll back by re-applying the previous definition (20260914120000_concurrency_hardening.sql plus the soft-hold
-- migrations) -- or simply: the added blocks are self-contained and can be removed.

CREATE OR REPLACE FUNCTION public.reserve_booking_slots(p_booking_id uuid, p_learner_id uuid, p_course_id uuid, p_slots jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_slot record;
  v_day record;
  v_pair record;
  v_reserved integer := 0;
  v_gap_mins int;
  v_gap interval;
  v_conflict boolean;
  v_instructors uuid[];
begin
  -- 1. Serialize concurrent calls for the same booking.
  perform 1 from public.booking b where b.id = p_booking_id for update;

  -- 1b. One instructor per learner per course: serialise every reservation for this learner and course, so two
  --     concurrent bookings cannot each decide "no other instructor yet". (Namespace differs from the 'l:' locks.)
  perform pg_advisory_xact_lock(hashtext('lc:' || p_learner_id::text), hashtext(p_course_id::text));

  select coalesce((value->>'instructor_gap_minutes')::int, 0)
    into v_gap_mins
    from public.app_settings
    where key = 'booking_flow';
  v_gap_mins := coalesce(v_gap_mins, 0);
  v_gap := make_interval(mins => v_gap_mins);

  -- 2. Serialize every reservation that touches this learner on a given date
  --    (cross-booking same-learner lessons are judged on live state).
  for v_day in
    select distinct x.date as d
    from jsonb_to_recordset(p_slots) as x(date date, start_time time, end_time time, instructor_id uuid)
    order by 1
  loop
    perform pg_advisory_xact_lock(
      hashtext('l:' || p_learner_id::text),
      (v_day.d - date '2000-01-01')::integer
    );
  end loop;

  -- 3. Serialize every reservation touching the same instructor+date (sorted
  --    so two concurrent plans for one instructor can never deadlock).
  for v_pair in
    select distinct x.instructor_id as i, x.date as d
    from jsonb_to_recordset(p_slots) as x(date date, start_time time, end_time time, instructor_id uuid)
    order by 1, 2
  loop
    perform pg_advisory_xact_lock(
      hashtext(v_pair.i::text),
      (v_pair.d - date '2000-01-01')::integer
    );
  end loop;

  -- 4. Free up slots whose hold window lapsed (other bookings only). Under the
  --    advisories above, this can never race a confirm that is busy flipping.
  perform public._expire_stale_booking_holds(p_booking_id);

  -- 4b. One instructor per learner per course. The instructors of THIS reservation:
  v_instructors := array(
    select distinct x.instructor_id
    from jsonb_to_recordset(p_slots) as x(date date, start_time time, end_time time, instructor_id uuid)
    where x.instructor_id is not null
  );
  --     A learner who already has a paid / confirmed / active lesson for this course with ANOTHER instructor
  --     cannot be given a second one. Unpaid holds (pending_payment) do not count here: they are replaced
  --     below once this reservation has succeeded. Finished or removed lessons do not count either.
  if exists (
    select 1
    from public."Schedule" s
    where s.learner_id = p_learner_id
      and s.course_id = p_course_id
      and s.booking_id is distinct from p_booking_id
      and s.instructor_id is not null
      and s.status not in ('cancelled', 'rejected', 'missed', 'completed', 'pending_payment')
      and s.instructor_id <> all (v_instructors)
  ) then
    return jsonb_build_object(
      'ok', false,
      'error', 'already_assigned',
      'message', 'You already have an instructor for this course.'
    );
  end if;

  for v_slot in
    select *
    from jsonb_to_recordset(p_slots) as t(
      date date,
      start_time time,
      end_time time,
      instructor_id uuid
    )
  loop
    -- OTHER bookings' active rows block the travel-gap-extended window.
    select exists (
      select 1
      from public."Schedule" o
      where o.instructor_id = v_slot.instructor_id
        and o.date = v_slot.date
        and o.status not in ('cancelled', 'rejected')
        and o.booking_id is distinct from p_booking_id
        and o.start_time - v_gap < v_slot.end_time
        and v_slot.start_time < o.end_time + v_gap
    )
    into v_conflict;

    if v_conflict then
      return jsonb_build_object(
        'ok', false,
        'error', 'slot_conflict',
        'message', 'This time slot is no longer available. Please choose another slot.',
        'slot', jsonb_build_object(
          'date', v_slot.date,
          'start_time', v_slot.start_time,
          'end_time', v_slot.end_time
        )
      );
    end if;

    -- This booking's own rows still can't overlap (consecutive same-learner
    -- pairs are non-overlapping so they pass here unchanged).
    select exists (
      select 1
      from public."Schedule" o
      where o.booking_id = p_booking_id
        and o.instructor_id = v_slot.instructor_id
        and o.date = v_slot.date
        and o.status not in ('cancelled', 'rejected')
        and o.start_time < v_slot.end_time
        and v_slot.start_time < o.end_time
    )
    into v_conflict;

    if v_conflict then
      return jsonb_build_object(
        'ok', false,
        'error', 'slot_conflict',
        'message', 'This time slot overlaps one of your other lessons. Please choose another slot.',
        'slot', jsonb_build_object(
          'date', v_slot.date,
          'start_time', v_slot.start_time,
          'end_time', v_slot.end_time
        )
      );
    end if;

    insert into public."Schedule" (
      learner_id, instructor_id, course_id, lesson_id,
      date, start_time, end_time, status, enabled, booking_id, payment_id
    )
    values (
      p_learner_id, v_slot.instructor_id, p_course_id, null,
      v_slot.date, v_slot.start_time, v_slot.end_time,
      'pending_payment', false, p_booking_id, null
    );

    v_reserved := v_reserved + 1;
  end loop;

  -- Consecutive-slot rule (max 2/day, same-day lessons back-to-back) across
  -- ALL of the learner's bookings, not just this one. Raising here rolls back
  -- every insert made above.
  select exists (
    select 1
    from (
      select date,
             count(*) > 2 as too_many,
             bool_or(prev_end is not null and prev_end <> start_time) as not_consecutive
      from (
        select s.date, s.start_time,
               lag(s.end_time) over (partition by s.date order by s.start_time) as prev_end
        from public."Schedule" s
        join public.booking b on b.id = s.booking_id
        where b.learner_id = p_learner_id
          and s.status in ('pending_payment', 'booked')
      ) x
      group by date
    ) g
    where g.too_many or g.not_consecutive
  )
  into v_conflict;

  if v_conflict then
    raise exception 'consecutive_slot_rule violated for learner %', p_learner_id
      using errcode = 'P0001';
  end if;

  -- 5. This reservation stands. The same learner's EARLIER unpaid reservation for this course with another
  --    instructor (the customer went back and picked again) is released, so only one instructor is ever live.
  with released as (
    update public."Schedule" s
       set status = 'cancelled'
     where s.learner_id = p_learner_id
       and s.course_id = p_course_id
       and s.booking_id is distinct from p_booking_id
       and s.status = 'pending_payment'
       and s.instructor_id <> all (v_instructors)
    returning s.booking_id
  )
  update public.booking b
     set status = 'abandoned'
   where b.id in (select booking_id from released)
     and b.status = 'created';

  return jsonb_build_object(
    'ok', true,
    'reserved', v_reserved,
    'booking_id', p_booking_id
  );
exception
  when exclusion_violation then
    return jsonb_build_object(
      'ok', false,
      'error', 'slot_conflict',
      'message', 'This time slot was just taken by someone else. Please choose another slot.'
    );
  when others then
    if sqlerrm like '%consecutive_slot_rule%' then
      return jsonb_build_object(
        'ok', false,
        'error', 'slot_conflict',
        'message', 'The generated schedule violates the booking rules. Please choose another slot.'
      );
    end if;
    raise;
end;
$function$;
