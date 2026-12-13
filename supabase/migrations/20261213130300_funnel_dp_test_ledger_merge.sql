-- Merges the short-lived isolated test ledger back into the shared deposit ledger, so the Operations Webapp
-- Payment Tracker / Learner management (which read funnel_dp_payments) can see Razorpay test deposits.
-- Additive constraint widening only; existing rows are never modified.

alter table public.funnel_dp_payments drop constraint if exists funnel_dp_payments_mode_check;
alter table public.funnel_dp_payments add constraint funnel_dp_payments_mode_check
  check (mode in ('test', 'gateway_test', 'live'));

alter table public.funnel_dp_payments drop constraint if exists funnel_dp_payments_status_check;
alter table public.funnel_dp_payments add constraint funnel_dp_payments_status_check
  check (status in ('creating', 'created', 'authorized', 'captured', 'failed', 'cancelled', 'superseded', 'refunded'));

alter table public.funnel_dp_payments alter column order_id drop not null;
alter table public.funnel_dp_payments
  add column if not exists attempt_expires_at timestamptz not null default (now() + interval '30 seconds');

do $$
begin
  if to_regclass('public.funnel_dp_test_payments') is not null then
    insert into public.funnel_dp_payments
      (id, shortage_id, client_session_id, lead_id, gateway, mode, order_id, payment_id, amount, currency, status,
       method, failure_code, failure_description, failure_reason, raw_order, raw_payment, attempts,
       paid_at, created_at, updated_at, attempt_expires_at)
    select id, shortage_id, client_session_id, lead_id, gateway, mode, order_id, payment_id, amount, currency, status,
       method, failure_code, failure_description, failure_reason, raw_order, raw_payment, attempts,
       paid_at, created_at, updated_at, attempt_expires_at
    from public.funnel_dp_test_payments
    on conflict do nothing;
  end if;

  if to_regclass('public.funnel_dp_test_payment_events') is not null then
    -- the live events table uses a bigint identity id, so let it generate; copy only new events
    insert into public.funnel_dp_payment_events (shortage_id, payment_id, event_type, detail, created_at)
    select t.shortage_id, t.payment_id, t.event_type, t.detail, t.created_at
    from public.funnel_dp_test_payment_events t
    where not exists (
      select 1 from public.funnel_dp_payment_events e
      where e.shortage_id = t.shortage_id and e.event_type = t.event_type and e.detail = t.detail
    );
  end if;
end $$;

drop table if exists public.funnel_dp_test_payment_events;
drop table if exists public.funnel_dp_test_payments;
drop function if exists public.complete_dp_test_gateway_payment(uuid, uuid, text, text, text, jsonb, timestamptz, text);
