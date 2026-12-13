-- Additive gateway staging for the shared database. Does not enable checkout.
-- No existing cleanup, DP retry rows, or payment RPCs are changed here.
-- Apply separately, not via a bulk push of the historical merged migrations.

alter table public.booking add column if not exists payment_enrollment_id uuid
  references public.enrollment(id) on delete set null;
alter table public.booking add column if not exists onboarding_email_sent_at timestamptz;

create table if not exists public.booking_gateway_orders (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references public.booking(id) on delete restrict,
  enrollment_id uuid not null references public.enrollment(id) on delete restrict,
  learner_id uuid not null references public."Learner"(id) on delete restrict,
  amount numeric(10,2) not null check (amount > 0),
  mode text not null check (mode in ('gateway_test', 'live')),
  key_id text not null,
  order_id text unique,
  gateway_payment_id text unique,
  status text not null default 'creating' check (status in ('creating', 'ready', 'captured')),
  attempt_expires_at timestamptz not null default (now() + interval '30 seconds'),
  created_at timestamptz not null default now(),
  captured_at timestamptz
);
alter table public.booking_gateway_orders enable row level security;
revoke all on public.booking_gateway_orders from public, anon, authenticated;
grant all on public.booking_gateway_orders to service_role;

-- The capture, enrollment activation, LL pipeline and booking status commit together.
-- Only the server can call this, AFTER checking Razorpay's signature and captured amount.
create function public.complete_booking_gateway_payment(
  p_checkout_id uuid, p_order_id text, p_gateway_payment_id text,
  p_services text[], p_pipeline_note text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c public.booking_gateway_orders%rowtype;
  b public.booking%rowtype;
  e public.enrollment%rowtype;
  l public."Learner"%rowtype;
  v_lessons integer;
  v_unlock integer[];
  v_app_id uuid;
  v_services jsonb;
  v_merged text[];
  v_added text[];
  v_half boolean;
  v_pending boolean;
  v_progress jsonb;
begin
  select * into c from public.booking_gateway_orders where id = p_checkout_id for update;
  if not found or c.order_id is distinct from p_order_id then raise exception 'checkout_mismatch'; end if;
  if c.status = 'captured' then
    if c.gateway_payment_id is distinct from p_gateway_payment_id then raise exception 'payment_mismatch'; end if;
    return jsonb_build_object('success', true, 'alreadyCompleted', true, 'paymentId', c.id, 'bookingId', c.booking_id);
  end if;
  if c.status <> 'ready' then raise exception 'checkout_not_ready'; end if;
  select * into b from public.booking where id = c.booking_id for update;
  if not found or b.status not in ('created', 'abandoned') then raise exception 'booking_not_payable'; end if;
  select * into e from public.enrollment where id = c.enrollment_id for update;
  if not found or b.learner_id is distinct from c.learner_id or e.learner_id is distinct from c.learner_id
     or b.payment_enrollment_id is distinct from e.id then raise exception 'booking_mismatch'; end if;
  if e.payment_id is not null then raise exception 'enrollment_already_has_payment'; end if;
  v_half := b.installment_mode = 'first_half';
  if c.amount <> (case when v_half then b.installment1_amount else b.total_amount end)
     then raise exception 'quote_changed'; end if;
  select * into l from public."Learner" where id = c.learner_id;

  insert into public.payment(id, learner_id, amount, email, phone, name, payment_type,
    status, installment_type, installment1_amount, installment2_amount, gateway, gateway_reference)
  values(c.id, c.learner_id, c.amount, l.email, l.phone, l.name, 'course', 'completed',
    b.installment_mode, b.installment1_amount, b.installment2_amount, 'razorpay', p_gateway_payment_id);

  v_unlock := '{}'::integer[];
  if b.case_type <> 'rto_only' then
    select greatest(1, coalesce(nullif(total_lessons,0), nullif(duration,0), 10)::integer)
      into v_lessons from public."Courses" where id = b.course_id;
    if v_lessons is null then raise exception 'course_not_found'; end if;
    select array_agg(n) into v_unlock from generate_series(1, case when v_half then 1 else v_lessons end) n;
  end if;

  -- Held plans stay 'pending' until Ops approves in review-booking. If holds already
  -- expired (status='cancelled') before payment, there is nothing in review-booking, so
  -- confirm-booking routes to assign_later and the enrollment must be 'active'.
  v_pending := b.case_type <> 'rto_only' and exists(
    select 1 from public."Schedule" where booking_id = b.id and status = 'pending_payment'
  );

  v_progress := case
    when b.case_type = 'rto_only' then e.progress
    else coalesce(e.progress, '{}'::jsonb) || jsonb_build_object(
      'completed_lessons', coalesce(e.progress->'completed_lessons', '[]'::jsonb),
      'current_lesson', coalesce(e.progress->'current_lesson', '1'::jsonb),
      'last_accessed', to_jsonb(now())
    )
  end;

  update public.enrollment set payment_id = c.id,
    payment_status = case when v_half then 'half_paid' else 'full_paid' end,
    status = case when v_pending then 'pending'::public.enrollment_status else 'active'::public.enrollment_status end,
    unlocked_lessons = v_unlock,
    progress = v_progress
  where id = e.id;

  if cardinality(p_services) > 0 then
    -- Serialize two different purchases by the same learner too.
    perform pg_advisory_xact_lock(hashtextextended('gateway-ll:' || c.learner_id::text, 0));
    select id, services into v_app_id, v_services from public.ll_applications
      where learner_id = c.learner_id and status not in ('dl_delivered','closed')
      order by created_at desc limit 1 for update;
    if v_app_id is null then
      insert into public.ll_applications(learner_id, services, status, acquired_via_funnel)
        values(c.learner_id, to_jsonb(p_services), 'payment_received', true) returning id into v_app_id;
      insert into public.ll_pipeline_events(application_id, learner_id, event_type, to_status, actor_name, note)
        values(v_app_id, c.learner_id, 'status_change', 'payment_received', 'System', p_pipeline_note);
    else
      select array_agg(s) into v_added from (
        select unnest(p_services) as s
        except
        select jsonb_array_elements_text(coalesce(v_services,'[]'::jsonb)) as s
      ) diff_services;
      if coalesce(cardinality(v_added), 0) > 0 then
        select array_agg(s) into v_merged from (
          select jsonb_array_elements_text(coalesce(v_services,'[]'::jsonb)) as s
          union
          select unnest(p_services) as s
        ) all_services;
        update public.ll_applications set services = to_jsonb(v_merged), updated_at = now() where id = v_app_id;
        insert into public.ll_pipeline_events(application_id, learner_id, event_type, actor_name, note)
          values(v_app_id, c.learner_id, 'note', 'System',
            'New service added by a website purchase: ' || array_to_string(v_added, ', '));
      end if;
    end if;
  end if;

  -- A late successful payment is retained even after the reservation janitor ran.
  -- confirm-booking handles expired slots using the existing manual-scheduling path.
  update public.booking set status = 'payment_completed', gateway_reference = p_gateway_payment_id,
    updated_at = now() where id = b.id;
  update public.booking_gateway_orders set status = 'captured', gateway_payment_id = p_gateway_payment_id,
    captured_at = now() where id = c.id;
  return jsonb_build_object('success', true, 'alreadyCompleted', false, 'paymentId', c.id, 'bookingId', b.id);
end;
$$;
revoke all on function public.complete_booking_gateway_payment(uuid,text,text,text[],text) from public, anon, authenticated;
grant execute on function public.complete_booking_gateway_payment(uuid,text,text,text[],text) to service_role;

create function public.complete_dp_gateway_payment(
  p_shortage_id uuid,
  p_dp_payment_id uuid,
  p_order_id text,
  p_gateway_payment_id text,
  p_method text,
  p_raw_payment jsonb,
  p_paid_at timestamptz,
  p_mode text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.funnel_instructor_shortages%rowtype;
  p public.funnel_dp_payments%rowtype;
begin
  select * into s from public.funnel_instructor_shortages where id = p_shortage_id for update;
  if not found then raise exception 'shortage_not_found'; end if;

  if s.payment_status = 'paid' then
    if s.payment_id is not null and s.payment_id is distinct from p_gateway_payment_id then
      raise exception 'payment_mismatch';
    end if;
    return jsonb_build_object('paid', true, 'alreadyPaid', true);
  end if;

  select * into p from public.funnel_dp_payments where id = p_dp_payment_id for update;
  if not found or p.shortage_id is distinct from p_shortage_id or p.order_id is distinct from p_order_id then
    raise exception 'dp_order_mismatch';
  end if;

  update public.funnel_instructor_shortages
  set payment_status = 'paid',
      status = 'paid',
      payment_id = p_gateway_payment_id,
      payment_order_id = p_order_id,
      paid_at = p_paid_at,
      updated_at = p_paid_at
  where id = s.id;

  update public.funnel_dp_payments
  set status = 'captured',
      payment_id = p_gateway_payment_id,
      method = p_method,
      raw_payment = p_raw_payment,
      attempts = coalesce(attempts, 0) + 1,
      paid_at = p_paid_at,
      failure_code = null,
      failure_description = null,
      failure_reason = null,
      updated_at = p_paid_at
  where id = p.id;

  insert into public.funnel_dp_payment_events (shortage_id, payment_id, event_type, detail)
  values (
    s.id,
    p.id,
    'payment_captured',
    jsonb_build_object('paymentId', p_gateway_payment_id, 'gatewayStatus', 'captured', 'mode', p_mode)
  );

  return jsonb_build_object('paid', true, 'alreadyPaid', false);
end;
$$;
revoke all on function public.complete_dp_gateway_payment(uuid,uuid,text,text,text,jsonb,timestamptz,text) from public, anon, authenticated;
grant execute on function public.complete_dp_gateway_payment(uuid,uuid,text,text,text,jsonb,timestamptz,text) to service_role;

