-- =============================================================================
-- Fix confirm_booking_slots lesson_id assignment (all classes got Lesson 1).
--
-- Root cause: PL/pgSQL `for v_row in select ..., (select ... l.number = v_lesson_index)`
-- evaluates the cursor query ONCE at loop entry when v_lesson_index = 1; updating
-- v_lesson_index inside the loop never re-binds it, so all 10 held Schedule rows
-- received Lesson 1's lesson_id and learner.ts `useSchedule().single()` failed
-- with multiple rows ("Not available" on /lesson/:lessonId Session Details).
--
-- Fix: bind each held row's sequential lesson number in SQL via
-- `row_number() over (order by s.date asc, s.start_time asc, s.id asc)`.
-- Applies to future confirmations only; no historical schedules are rewritten.
-- Function replacement is idempotent.
-- =============================================================================

create or replace function public.confirm_booking_slots(
  p_booking_id uuid,
  p_payment_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_learner_id uuid;
  v_course_id uuid;
  v_created_at timestamptz;
  v_hold_minutes int;
  v_gap_mins int;
  v_gap interval;
  v_row record;
  v_day record;
  v_pair record;
  v_scheduled int := 0;
  v_expected int;
  v_conflict boolean;
  v_rows jsonb := '[]'::jsonb;
begin
  -- 1. Serialize on the booking row.
  select b.status, b.learner_id, b.course_id, b.created_at
  into v_status, v_learner_id, v_course_id, v_created_at
  from public.booking b
  where b.id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found',
      'message', 'Booking not found.');
  end if;

  if v_status = 'confirmed' then
    return jsonb_build_object(
      'ok', true,
      'scheduling_mode', 'already_confirmed',
      'scheduled', 0
    );
  end if;

  if v_status not in ('created', 'payment_completed') then
    return jsonb_build_object('ok', false, 'error', 'invalid_state',
      'message', 'Cannot confirm a booking in state "' || v_status || '".');
  end if;

  select coalesce((value->>'hold_minutes')::int, 30),
         coalesce((value->>'instructor_gap_minutes')::int, 0)
  into v_hold_minutes, v_gap_mins
  from public.app_settings
  where key = 'booking_flow';
  v_hold_minutes := coalesce(v_hold_minutes, 30);
  v_gap := make_interval(mins => coalesce(v_gap_mins, 0));

  -- 2+3. Advisory locks BEFORE touching any schedule row: learner/date, then
  --      instructor/date, both sorted (= same order as reserve/change).
  if v_status in ('created', 'payment_completed') then
    for v_day in
      select distinct s.date as d
      from public."Schedule" s
      where s.booking_id = p_booking_id
        and s.status = 'pending_payment'
      order by 1
    loop
      perform pg_advisory_xact_lock(
        hashtext('l:' || v_learner_id::text),
        (v_day.d - date '2000-01-01')::integer
      );
    end loop;

    for v_pair in
      select distinct s.instructor_id as i, s.date as d
      from public."Schedule" s
      where s.booking_id = p_booking_id
        and s.status = 'pending_payment'
      order by 1, 2
    loop
      perform pg_advisory_xact_lock(
        hashtext(v_pair.i::text),
        (v_pair.d - date '2000-01-01')::integer
      );
    end loop;
  end if;

  -- 4. Read held rows in chronological lesson order (under booking + wedge locks).
  for v_row in
    select s.id, s.date, s.start_time, s.end_time
    from public."Schedule" s
    where s.booking_id = p_booking_id
      and s.status = 'pending_payment'
    order by s.date asc, s.start_time asc, s.id asc
    for update
  loop
    v_rows := v_rows || jsonb_build_object(
      'id', v_row.id,
      'date', v_row.date,
      'start_time', v_row.start_time,
      'end_time', v_row.end_time
    );
  end loop;

  if v_rows = '[]'::jsonb then
    update public.booking set status = 'confirmed' where id = p_booking_id;
    return jsonb_build_object(
      'ok', true,
      'scheduling_mode', 'assign_later',
      'scheduled', 0
    );
  end if;

  if v_created_at < now() - make_interval(mins => v_hold_minutes) then
    update public."Schedule"
    set status = 'cancelled'
    where booking_id = p_booking_id
      and status = 'pending_payment';
    update public.booking set status = 'confirmed' where id = p_booking_id;
    return jsonb_build_object(
      'ok', false,
      'error', 'hold_expired',
      'message', 'Your reservation window expired while you paid.',
      'scheduling_mode', 'assign_later'
    );
  end if;

  select exists (
    select 1
    from public."Schedule" o
    where o.status not in ('cancelled', 'rejected')
      and o.booking_id is distinct from p_booking_id
      and exists (
        select 1
        from public."Schedule" s
        where s.booking_id = p_booking_id
          and s.status = 'pending_payment'
          and s.instructor_id = o.instructor_id
          and s.date = o.date
          and o.start_time - v_gap < s.end_time
          and s.start_time < o.end_time + v_gap
      )
  )
  into v_conflict;

  if v_conflict then
    update public."Schedule"
    set status = 'cancelled'
    where booking_id = p_booking_id
      and status = 'pending_payment';
    update public.booking set status = 'confirmed' where id = p_booking_id;
    return jsonb_build_object(
      'ok', false,
      'error', 'slot_conflict',
      'message', 'One of your chosen slots became unavailable while you paid.',
      'scheduling_mode', 'assign_later'
    );
  end if;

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
        where b.learner_id = v_learner_id
          and s.status in ('pending_payment', 'booked', 'tentative')
      ) x
      group by date
    ) g
    where g.too_many or g.not_consecutive
  )
  into v_conflict;

  if v_conflict then
    update public."Schedule"
    set status = 'cancelled'
    where booking_id = p_booking_id
      and status = 'pending_payment';
    update public.booking set status = 'confirmed' where id = p_booking_id;
    return jsonb_build_object(
      'ok', false,
      'error', 'slot_conflict',
      'message', 'Your held schedule violates the booking rules.',
      'scheduling_mode', 'assign_later'
    );
  end if;

  -- Flip each held row to TENTATIVE and attach Lesson 1..N sequentially.
  v_expected := jsonb_array_length(v_rows);
  for v_row in
    with ordered as (
      select s.id,
             row_number() over (order by s.date asc, s.start_time asc, s.id asc) as seq
      from public."Schedule" s
      where s.booking_id = p_booking_id
        and s.status = 'pending_payment'
    )
    select o.id, l.id as lesson_id
    from ordered o
    left join public."Lesson" l
      on l.course_id = v_course_id
     and l.number = o.seq
    order by o.seq
  loop
    update public."Schedule"
    set status = 'tentative',
        "isTentative" = true,
        enabled = false,
        payment_id = p_payment_id,
        lesson_id = v_row.lesson_id,
        otp = null
    where id = v_row.id
      and booking_id = p_booking_id
      and status = 'pending_payment';

    if not found then
      raise exception 'confirm_race lost a held row for booking %', p_booking_id
        using errcode = 'P0001';
    end if;

    v_scheduled := v_scheduled + 1;
  end loop;

  if v_scheduled < v_expected then
    raise exception 'confirm_race partial flip for booking %', p_booking_id
      using errcode = 'P0001';
  end if;

  update public.booking
  set status = 'confirmed'
  where id = p_booking_id;

  return jsonb_build_object(
    'ok', true,
    'scheduling_mode', 'direct',
    'scheduled', v_scheduled,
    'rows', v_rows
  );
exception
  when others then
    if sqlerrm like '%confirm_race%' then
      update public."Schedule"
      set status = 'cancelled'
      where booking_id = p_booking_id
        and status = 'pending_payment';
      update public.booking set status = 'confirmed' where id = p_booking_id;
      return jsonb_build_object(
        'ok', false,
        'error', 'slot_conflict',
        'message', 'A lesson was released while you paid. Your slots are safe again — we''ll schedule for you.',
        'scheduling_mode', 'assign_later'
      );
    end if;
    raise;
end;
$$;

revoke all on function public.confirm_booking_slots(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.confirm_booking_slots(uuid, uuid)
  to service_role;

