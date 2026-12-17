-- A lesson hold is not a payment commitment. Change the booking and its
-- enrollment together, before either payment path locks the saved amounts.
alter table public.booking add column if not exists payment_plan_locked_at timestamptz;

create or replace function public.change_held_booking_payment_plan(
  p_booking_id uuid, p_client_session_id uuid, p_mode text, p_hold_minutes integer
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  b public.booking%rowtype;
  total_paise numeric;
  first_paise numeric;
  saved_plan jsonb;
  saved_enrollment public.enrollment%rowtype;
begin
  if p_mode is null or p_mode not in ('full', 'first_half') then
    return jsonb_build_object('error', 'validation_error');
  end if;

  select * into b from public.booking where id = p_booking_id for update;
  if not found or b.course_id is null or not exists (
    select 1 from public.booking_slot_holds h
     where h.client_session_id = p_client_session_id and h.status = 'converted'
       and h.converted_booking_id = b.id
  ) then
    return jsonb_build_object('error', 'payment_plan_unavailable');
  end if;

  saved_plan := jsonb_build_object('mode', b.installment_mode,
    'installment1', b.installment1_amount, 'installment2', b.installment2_amount);
  if b.status in ('payment_completed', 'confirmed') or b.payment_plan_locked_at is not null
    or exists (select 1 from public.booking_gateway_orders where booking_id = b.id) then
    return jsonb_build_object('installment', saved_plan, 'locked', true);
  end if;

  if b.status is distinct from 'created'
    or coalesce(b.hold_started_at, b.created_at) + make_interval(mins => p_hold_minutes) <= clock_timestamp()
    or not exists (select 1 from public."Schedule" s where s.booking_id = b.id and s.status = 'pending_payment') then
    return jsonb_build_object('error', 'hold_expired');
  end if;

  -- Match create-booking: Demo Lesson orders cannot switch to an installment.
  if p_mode = 'first_half' and b.course_name ~* '^[[:space:]]*demo' then
    return jsonb_build_object('error', 'full_payment_only');
  end if;

  total_paise := round(b.total_amount::numeric * 100);
  first_paise := case when p_mode = 'first_half' then round(total_paise / 2) else total_paise end;

  update public.enrollment set installment_mode = p_mode,
    installment1_amount = first_paise / 100,
    installment2_amount = (total_paise - first_paise) / 100,
    unlocked_lessons = case when p_mode = 'first_half' then array[1] else array[]::integer[] end
  where id = b.payment_enrollment_id and learner_id = b.learner_id and acquired_via_funnel is true
    and status = 'pending' and payment_status = 'pending' and payment_id is null
  returning * into saved_enrollment;
  if not found then
    return jsonb_build_object('error', 'payment_plan_unavailable');
  end if;
  -- Do not commit a different booking split if an enrollment trigger rewrites it.
  if saved_enrollment.installment_mode is distinct from p_mode
    or saved_enrollment.installment1_amount is distinct from first_paise / 100
    or saved_enrollment.installment2_amount is distinct from (total_paise - first_paise) / 100 then
    raise exception 'Enrollment did not accept the payment plan';
  end if;

  update public.booking set installment_mode = p_mode,
    installment1_amount = first_paise / 100,
    installment2_amount = (total_paise - first_paise) / 100
  where id = b.id;

  return jsonb_build_object('installment', jsonb_build_object('mode', p_mode,
    'installment1', first_paise / 100, 'installment2', (total_paise - first_paise) / 100), 'locked', false);
end;
$$;

revoke all on function public.change_held_booking_payment_plan(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.change_held_booking_payment_plan(uuid, uuid, text, integer) to service_role;
