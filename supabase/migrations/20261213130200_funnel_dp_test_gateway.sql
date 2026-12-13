-- Isolate Razorpay test deposits from the existing deposit orders and their constraints.
create table public.funnel_dp_test_payments (like public.funnel_dp_payments including defaults);
alter table public.funnel_dp_test_payments
  alter column order_id drop not null,
  add column attempt_expires_at timestamptz not null default (now() + interval '30 seconds'),
  add primary key (id),
  add unique (order_id),
  add unique (payment_id),
  add foreign key (shortage_id) references public.funnel_instructor_shortages(id),
  add check (mode = 'gateway_test'),
  add check (amount > 0),
  add check (status in ('creating','created','authorized','captured','failed','cancelled','superseded','refunded'));
create unique index funnel_dp_test_payments_one_open on public.funnel_dp_test_payments (shortage_id)
  where status in ('creating','created','failed','cancelled','authorized');
create unique index funnel_dp_test_payments_one_captured on public.funnel_dp_test_payments (shortage_id) where status = 'captured';
alter table public.funnel_dp_test_payments enable row level security;
revoke all on public.funnel_dp_test_payments from public, anon, authenticated;
grant all on public.funnel_dp_test_payments to service_role;

create table public.funnel_dp_test_payment_events (
  id uuid primary key default gen_random_uuid(),
  shortage_id uuid not null references public.funnel_instructor_shortages(id),
  payment_id uuid references public.funnel_dp_test_payments(id),
  event_type text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
alter table public.funnel_dp_test_payment_events enable row level security;
revoke all on public.funnel_dp_test_payment_events from public, anon, authenticated;
grant all on public.funnel_dp_test_payment_events to service_role;

create function public.complete_dp_test_gateway_payment(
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
  p public.funnel_dp_test_payments%rowtype;
begin
  select * into s from public.funnel_instructor_shortages where id = p_shortage_id for update;
  if not found then raise exception 'shortage_not_found'; end if;

  if s.payment_status = 'paid' then
    if s.payment_id is not null and s.payment_id is distinct from p_gateway_payment_id then
      raise exception 'payment_mismatch';
    end if;
    return jsonb_build_object('paid', true, 'alreadyPaid', true);
  end if;

  select * into p from public.funnel_dp_test_payments where id = p_dp_payment_id for update;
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

  update public.funnel_dp_test_payments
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

  insert into public.funnel_dp_test_payment_events (shortage_id, payment_id, event_type, detail)
  values (
    s.id,
    p.id,
    'payment_captured',
    jsonb_build_object('paymentId', p_gateway_payment_id, 'gatewayStatus', 'captured', 'mode', p_mode)
  );

  return jsonb_build_object('paid', true, 'alreadyPaid', false);
end;
$$;
revoke all on function public.complete_dp_test_gateway_payment(uuid,uuid,text,text,text,jsonb,timestamptz,text) from public, anon, authenticated;
grant execute on function public.complete_dp_test_gateway_payment(uuid,uuid,text,text,text,jsonb,timestamptz,text) to service_role;
