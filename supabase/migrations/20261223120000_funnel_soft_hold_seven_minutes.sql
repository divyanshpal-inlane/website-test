-- Only the pre-checkout tentative learner hold changes. Keep checkout hold/payment grace unchanged.
-- Seed the setting without overwriting a configured choice. Existing holds keep their stored expiry.
begin;

update public.app_settings
   set value = value || jsonb_build_object('soft_hold_minutes', 7)
 where key = 'booking_flow' and not (value ? 'soft_hold_minutes');

CREATE OR REPLACE FUNCTION public.create_booking_slot_hold(p_hold_group uuid, p_session uuid, p_lead uuid, p_course uuid, p_lessons jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_minutes int;
  v_gap int;
  v_expires timestamptz;
  v_fp_new text;
  v_reuse uuid;
  v_reuse_expires timestamptz;
  v_reuse_minutes int;
  v_conflict boolean;
  v_lessons int;
  v_pair record;
begin
  if p_session is null or p_course is null or p_hold_group is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_plan', 'message', 'Missing hold context.');
  end if;
  if jsonb_typeof(p_lessons) is distinct from 'array' or jsonb_array_length(p_lessons) = 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_plan', 'message', 'No lessons to hold.');
  end if;
  v_lessons := jsonb_array_length(p_lessons);

  select coalesce(
           case when value->>'soft_hold_minutes' ~ '^[0-9]{1,3}$' then
             case when (value->>'soft_hold_minutes')::int between 5 and 120
               then (value->>'soft_hold_minutes')::int end
           end,
           (value->>'hold_minutes')::int,
           15
         ),
         coalesce((value->>'instructor_gap_minutes')::int, 0)
    into v_minutes, v_gap
    from public.app_settings
    where key = 'booking_flow';
  v_minutes := coalesce(v_minutes, 15);
  v_gap := coalesce(v_gap, 0);

  -- 1. One hold-creation at a time per session (duplicate taps / retries).
  perform pg_advisory_xact_lock(hashtext('slot_hold_session:' || p_session::text));

  -- 2. Same instructor+day serialisation as reserve_booking_slots (sorted, so
  --    two concurrent calls can never deadlock).
  for v_pair in
    select distinct x.instructor_id as instr, x.date as d
    from jsonb_to_recordset(p_lessons) as x(lesson int, date date, start_time time, end_time time, instructor_id uuid)
    order by 1, 2
  loop
    perform pg_advisory_xact_lock(hashtext(v_pair.instr::text), (v_pair.d - date '2000-01-01')::integer);
  end loop;

  -- 3. Clear stale rows first: expired soft holds and expired pending booking
  --    holds (the same clean-up reserve_booking_slots performs).
  update public.booking_slot_holds
     set status = 'expired'
   where status = 'active' and expires_at <= now();
  perform public._expire_stale_booking_holds(null);

  -- 4. Re-use: this session already holds exactly this plan.
  select string_agg(format('%s %s %s %s', l.date, l.start_time, l.end_time, l.instructor_id), '|' order by l.lesson)
    into v_fp_new
    from jsonb_to_recordset(p_lessons) as l(lesson int, date date, start_time time, end_time time, instructor_id uuid);

  select g.hold_group, g.expires_at, g.minutes
    into v_reuse, v_reuse_expires, v_reuse_minutes
    from (
      select h.hold_group,
             max(h.expires_at) as expires_at,
             greatest(1, round(extract(epoch from (max(h.expires_at) - min(h.created_at))) / 60)::int) as minutes,
             string_agg(format('%s %s %s %s', h.date, h.start_time, h.end_time, h.instructor_id), '|' order by h.lesson) as fp,
             count(*) as n
        from public.booking_slot_holds h
       where h.client_session_id = p_session
         and h.status = 'active'
         and h.expires_at > now()
       group by h.hold_group
    ) g
   where g.fp = v_fp_new and g.n = v_lessons
   limit 1;

  if v_reuse is not null then
    return jsonb_build_object(
      'ok', true, 'reused', true, 'hold_group', v_reuse,
      'expires_at', v_reuse_expires, 'hold_minutes', v_reuse_minutes
    );
  end if;

  -- 5a. Lessons of this plan must not overlap each other (pure overlap).
  select exists (
    select 1
      from jsonb_to_recordset(p_lessons) as a(lesson int, date date, start_time time, end_time time, instructor_id uuid)
      join jsonb_to_recordset(p_lessons) as b(lesson int, date date, start_time time, end_time time, instructor_id uuid)
        on a.lesson < b.lesson
       and a.instructor_id = b.instructor_id
       and a.date = b.date
       and a.start_time < b.end_time
       and b.start_time < a.end_time
  ) into v_conflict;
  if v_conflict then
    return jsonb_build_object('ok', false, 'error', 'invalid_plan', 'message', 'Two lessons in this plan overlap.');
  end if;

  -- 5b. Existing bookings / reservations (buffered by the travel gap).
  select exists (
    select 1
      from jsonb_to_recordset(p_lessons) as l(lesson int, date date, start_time time, end_time time, instructor_id uuid)
     where exists (
        select 1 from public."Schedule" o
         where o.instructor_id = l.instructor_id
           and o.date = l.date
           and o.status not in ('cancelled', 'rejected')
           and o.start_time - make_interval(mins => v_gap) < l.end_time
           and l.start_time < o.end_time + make_interval(mins => v_gap)
     )
  ) into v_conflict;
  if v_conflict then
    return jsonb_build_object(
      'ok', false, 'error', 'slot_conflict',
      'message', 'This time was just taken. Please choose another time.'
    );
  end if;

  -- 5c. Other customers' active, unexpired holds (buffered by the travel gap).
  select exists (
    select 1
      from jsonb_to_recordset(p_lessons) as l(lesson int, date date, start_time time, end_time time, instructor_id uuid)
     where exists (
        select 1 from public.booking_slot_holds h
         where h.status = 'active'
           and h.expires_at > now()
           and h.client_session_id <> p_session
           and h.instructor_id = l.instructor_id
           and h.date = l.date
           and h.start_time - make_interval(mins => v_gap) < l.end_time
           and l.start_time < h.end_time + make_interval(mins => v_gap)
     )
  ) into v_conflict;
  if v_conflict then
    return jsonb_build_object(
      'ok', false, 'error', 'slot_conflict',
      'message', 'This time is being held by another customer. Please choose another time.'
    );
  end if;

  v_expires := now() + make_interval(mins => v_minutes);

  -- 6. Replace this session's older holds and insert the new one. If the
  --    exclusion constraint still fires, the whole block is rolled back.
  begin
    update public.booking_slot_holds
       set status = 'released', released_at = now()
     where client_session_id = p_session
       and status = 'active';

    insert into public.booking_slot_holds (
      hold_group, client_session_id, lead_id, course_id, instructor_id,
      lesson, date, start_time, end_time, status, expires_at
    )
    select p_hold_group, p_session, p_lead, p_course, l.instructor_id,
           l.lesson, l.date, l.start_time, l.end_time, 'active', v_expires
      from jsonb_to_recordset(p_lessons) as l(lesson int, date date, start_time time, end_time time, instructor_id uuid);
  exception
    when exclusion_violation then
      return jsonb_build_object(
        'ok', false, 'error', 'slot_conflict',
        'message', 'This time was just taken. Please choose another time.'
      );
  end;

  return jsonb_build_object(
    'ok', true, 'reused', false, 'hold_group', p_hold_group,
    'expires_at', v_expires, 'hold_minutes', v_minutes
  );
end;
$function$;

commit;
