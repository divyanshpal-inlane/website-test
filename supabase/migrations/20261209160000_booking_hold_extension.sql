-- Booking hold extension: a customer who is PAYING keeps their lesson times, and one who is too late cannot pay.
--
-- The reservation window of a booking (booking_flow.hold_minutes, 15) used to run from booking.created_at and nothing could move it,
-- so a customer who sat on the payment step for longer paid for lessons that had already been released (the booking was paid and
-- confirmed, the lessons were cancelled, and the customer showed up nowhere).
--
--   * booking.hold_started_at (new, nullable): where the window starts. NULL = created_at, as before.
--   * booking_extend_hold(): called when the customer starts to pay and every minute while the payment window is open. While the
--     hold is still alive it moves it so that it ends payment_grace minutes from now, never beyond hold_max_minutes after the
--     booking was created. An expired hold is NOT revived: the function says so and the customer must pick times again.
--   * _expire_stale_booking_holds() and confirm_booking_slots() read the window from hold_started_at (else created_at).
-- Additive: with no extension recorded every number is exactly what it was.

alter table public.booking add column if not exists hold_started_at timestamptz;

update public.app_settings
   set value = value || jsonb_build_object(
         'hold_payment_grace_minutes', coalesce(value->'hold_payment_grace_minutes', to_jsonb(10)),
         'hold_max_minutes', coalesce(value->'hold_max_minutes', to_jsonb(45)))
 where key = 'booking_flow';

create or replace function public._expire_stale_booking_holds(p_exclude_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hold_minutes int;
begin
  select coalesce((value->>'hold_minutes')::int, 30)
    into v_hold_minutes
    from public.app_settings
    where key = 'booking_flow';
  v_hold_minutes := coalesce(v_hold_minutes, 30);

  update public."Schedule" s
  set status = 'cancelled'
  where s.status = 'pending_payment'
    and s.booking_id is not null
    and (p_exclude_booking_id is null or s.booking_id <> p_exclude_booking_id)
    and exists (
      select 1 from public.booking b
      where b.id = s.booking_id
        and coalesce(b.hold_started_at, b.created_at) < now() - make_interval(mins => v_hold_minutes)
    );
end;
$$;

-- confirm_booking_slots: unchanged except that the reservation window starts at hold_started_at (else created_at).
CREATE OR REPLACE FUNCTION public.confirm_booking_slots(p_booking_id uuid, p_payment_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  v_lesson_id uuid;
  v_lesson_index int := 1;
  v_scheduled int := 0;
  v_expected int;
  v_conflict boolean;
  v_rows jsonb := '[]'::jsonb;
begin
  -- 1. Serialize on the booking row.
  select b.status, b.learner_id, b.course_id, coalesce(b.hold_started_at, b.created_at)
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

  -- 4. Now it is safe to read the held rows (under booking + wedge locks).
  for v_row in
    select s.id, s.date, s.start_time, s.end_time
    from public."Schedule" s
    where s.booking_id = p_booking_id
      and s.status = 'pending_payment'
    order by s.id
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
    -- Nothing held: money-safe schedule-later path.
    update public.booking set status = 'confirmed' where id = p_booking_id;
    return jsonb_build_object(
      'ok', true,
      'scheduling_mode', 'assign_later',
      'scheduled', 0
    );
  end if;

  -- Hold-window check on live state. A paid booking whose reservation window
  -- lapsed is still money-safe: the caller converts this to confirmed +
  -- needs-scheduling (team arranges lessons) instead of failing.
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

  -- Buffered travel-gap conflict re-scan vs other bookings (own rows are the
  -- occupied slots here, so any hit means an interloper — cancel + fall back).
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

  -- Per-learner consecutive-slot rule across all of the learner's bookings
  -- (defense in depth; reserve already guarantees single-booking compliance).
  -- Tentative lessons from other (paid) bookings count too.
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

  -- Flip each held row to TENTATIVE (paid and held, but awaiting Ops approval):
  -- linked to the payment + course lesson, not yet on the live roster.
  -- "isTentative" = true mirrors the app's canonical tentative marker so the
  -- instructor views / matrix / earnings / daily emails treat it as tentative.
  v_expected := jsonb_array_length(v_rows);
  for v_row in
    select s.id,
           coalesce((
             select l.id from public."Lesson" l
             where l.course_id = v_course_id and l.number = v_lesson_index
             limit 1
           ), null) as lesson_id
    from public."Schedule" s
    where s.booking_id = p_booking_id
      and s.status = 'pending_payment'
    order by s.id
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
      -- Row released concurrently under our locks (defensive; cannot normally
      -- happen, thanks to the wedge locks).
      raise exception 'confirm_race lost a held row for booking %', p_booking_id
        using errcode = 'P0001';
    end if;

    v_scheduled := v_scheduled + 1;
    v_lesson_index := v_lesson_index + 1;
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
$function$;

-- booking_extend_hold: keep the lesson times of a customer who is paying.
--   returns { ok: true,  expires_at }                       the hold is alive (and now ends at expires_at)
--           { ok: false, error: 'hold_expired' }             too late: the customer must pick times again
--           { ok: false, error: 'not_pending' }              nothing to hold (already paid / not found)
create or replace function public.booking_extend_hold(p_booking_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_created timestamptz;
  v_start timestamptz;
  v_hold int;
  v_grace int;
  v_max int;
  v_expires timestamptz;
  v_new_expires timestamptz;
begin
  select b.status, b.created_at, coalesce(b.hold_started_at, b.created_at)
    into v_status, v_created, v_start
    from public.booking b where b.id = p_booking_id for update;
  if not found or v_status <> 'created' then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  select coalesce((value->>'hold_minutes')::int, 15),
         coalesce((value->>'hold_payment_grace_minutes')::int, 10),
         coalesce((value->>'hold_max_minutes')::int, 45)
    into v_hold, v_grace, v_max
    from public.app_settings where key = 'booking_flow';
  v_hold := coalesce(v_hold, 15); v_grace := coalesce(v_grace, 10); v_max := coalesce(v_max, 45);

  v_expires := v_start + make_interval(mins => v_hold);
  if v_expires <= now() then
    return jsonb_build_object('ok', false, 'error', 'hold_expired', 'expired_at', v_expires);
  end if;

  -- end payment_grace minutes from now, at most hold_max minutes after the booking was created, never earlier than it already is
  v_new_expires := greatest(v_expires, least(now() + make_interval(mins => v_grace), v_created + make_interval(mins => v_max)));
  if v_new_expires > v_expires then
    update public.booking set hold_started_at = v_new_expires - make_interval(mins => v_hold) where id = p_booking_id;
  end if;
  return jsonb_build_object('ok', true, 'expires_at', v_new_expires, 'extended', v_new_expires > v_expires);
end;
$$;

revoke all on function public.booking_extend_hold(uuid) from public, anon, authenticated;
grant execute on function public.booking_extend_hold(uuid) to service_role;
