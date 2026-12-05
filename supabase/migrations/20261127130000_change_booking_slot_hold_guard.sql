-- Phase 3: a reschedule must not move a lesson onto a slot another customer holds.
--
-- Change: public.change_booking_slot(uuid, bigint, date, time) keeps its signature and
-- its existing behaviour; it gains one extra check. Before calling the original
-- logic it takes the same locks reserve_booking_slots and create_booking_slot_hold
-- take (booking row first, then hashtext(instructor), date offset), then refuses
-- when a live soft hold on that instructor overlaps the target time (travel-gap
-- buffered, the same rule as the hold RPC).
--
-- Why in SQL and not only in the edge function: a check made earlier in the
-- function can be overtaken by a hold created in between. Under the shared lock
-- the check and the move are serialised with every hold, so exactly one of them
-- can win.
--
-- Unchanged: phase0_original_change_booking_slot (all Schedule rules, the
-- consecutive-slot rule, the phase0 change context) is not touched. When there are
-- no live holds the new branch is never taken, so existing reschedules behave as
-- before.

create or replace function public.change_booking_slot(p_booking_id uuid, p_schedule_id bigint, p_new_date date, p_new_start time without time zone)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
DECLARE
  ctx text;
  result jsonb;
  v_instr uuid;
  v_dur interval;
  v_end time;
  v_gap_mins int;
  v_gap interval;
  v_held boolean;
BEGIN
  -- 1. Same lock order as reserve_booking_slots: the booking row first.
  perform 1 from public.booking b where b.id = p_booking_id for update;

  -- 2. Only a lesson that is still live on this booking is checked for holds.
  --    Anything else falls through to the original function, which reports it.
  select s.instructor_id, (s.end_time - s.start_time)
    into v_instr, v_dur
    from public."Schedule" s
   where s.id = p_schedule_id
     and s.booking_id = p_booking_id
     and s.status in ('pending_payment', 'booked', 'tentative');

  if v_instr is not null then
    -- 3. The shared instructor+day lock (same key as the hold and reserve RPCs).
    perform pg_advisory_xact_lock(
      hashtext(v_instr::text),
      (p_new_date - date '2000-01-01')::integer
    );

    select coalesce((value->>'instructor_gap_minutes')::int, 0)
      into v_gap_mins
      from public.app_settings
     where key = 'booking_flow';
    v_gap := make_interval(mins => coalesce(v_gap_mins, 0));
    v_end := p_new_start + v_dur;

    -- 4. A live hold of another customer on this instructor, buffered by the gap.
    select exists (
      select 1
        from public.booking_slot_holds h
       where h.status = 'active'
         and h.expires_at > now()
         and h.instructor_id = v_instr
         and h.date = p_new_date
         and h.start_time - v_gap < v_end
         and p_new_start < h.end_time + v_gap
    ) into v_held;

    if v_held then
      return jsonb_build_object(
        'ok', false,
        'error', 'slot_conflict',
        'message', 'That time is no longer available or overlaps one of your other lessons. Please pick another slot.'
      );
    end if;
  end if;

  -- 5. The original reschedule, with its own checks, unchanged.
  ctx := current_setting('phase0.change_context', true);
  PERFORM set_config('phase0.change_context', jsonb_build_object('initiator','learner','responsible_party','unknown','reason_code','booking_slot_change','source','booking_slot_change','booking_id',p_booking_id)::text, true);
  result := public.phase0_original_change_booking_slot(p_booking_id, p_schedule_id, p_new_date, p_new_start);
  PERFORM set_config('phase0.change_context', coalesce(ctx, ''), true);
  RETURN result;
END
$function$;
