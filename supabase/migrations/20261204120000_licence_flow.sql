-- "Do you have a 4W licence?" -> LL for 4W / Yes, I have DL for 4W.
-- Additive only. See supabase/functions/_shared/licenceFlow.ts for the flow.

-- 1. Which licence the learner holds, on the booking (full-payment path) and on the token request (token path).
alter table public.booking add column if not exists licence_type text;
alter table public.booking drop constraint if exists booking_licence_type_check;
alter table public.booking add constraint booking_licence_type_check check (licence_type is null or licence_type in ('LL', 'DL'));

alter table public.funnel_instructor_shortages
  add column if not exists licence_type text,
  add column if not exists outcome_reason text,
  add column if not exists scheduling_status text not null default 'pending_scheduling';
alter table public.funnel_instructor_shortages drop constraint if exists funnel_shortages_licence_type_check;
alter table public.funnel_instructor_shortages add constraint funnel_shortages_licence_type_check check (licence_type is null or licence_type in ('LL', 'DL'));
alter table public.funnel_instructor_shortages drop constraint if exists funnel_shortages_outcome_reason_check;
alter table public.funnel_instructor_shortages add constraint funnel_shortages_outcome_reason_check check (outcome_reason is null or outcome_reason in ('NOT_IN_POLYGON', 'NO_SLOTS_AVAILABLE'));
alter table public.funnel_instructor_shortages drop constraint if exists funnel_shortages_scheduling_status_check;
alter table public.funnel_instructor_shortages add constraint funnel_shortages_scheduling_status_check check (scheduling_status in ('pending_scheduling', 'scheduled', 'cancelled'));

-- 2. Work that follows a successful payment, kept apart from the payment itself: each item is idempotent (dedupe_key),
--    retryable, and a failure never touches the payment. Processed inline right after the payment and again by cron.
create table if not exists public.funnel_outbox (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('cratio_lead', 'sales_task', 'schedule_management', 'dp_cratio_lead')),
  dedupe_key text not null unique,
  booking_id uuid,
  shortage_id uuid,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  done_at timestamptz
);
create index if not exists funnel_outbox_due_idx on public.funnel_outbox (next_attempt_at) where status in ('pending', 'failed', 'processing');
alter table public.funnel_outbox enable row level security;
revoke all on public.funnel_outbox from anon, authenticated;

-- 3. The sales-call task for RTO services (one per paid request; the note is the only LL / DL difference).
create table if not exists public.funnel_sales_tasks (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  kind text not null default 'rto_services_call',
  lead_id uuid,
  booking_id uuid,
  shortage_id uuid,
  licence_type text check (licence_type is null or licence_type in ('LL', 'DL')),
  outcome text check (outcome is null or outcome in ('A', 'B')),
  note text not null,
  status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
  assigned_to text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.funnel_sales_tasks enable row level security;
revoke all on public.funnel_sales_tasks from anon, authenticated;

-- 4. A payment that failed or was abandoned releases the held lessons at once (the janitor does it later anyway).
create or replace function public.release_booking_after_failed_payment(p_booking_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_released integer := 0;
begin
  select status into v_status from public.booking where id = p_booking_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- only an unpaid booking can be released: a paid / confirmed one is never touched
  if v_status <> 'created' then
    return jsonb_build_object('ok', true, 'released', 0, 'status', v_status);
  end if;
  update public."Schedule" set status = 'cancelled' where booking_id = p_booking_id and status = 'pending_payment';
  get diagnostics v_released = row_count;
  update public.booking set status = 'abandoned' where id = p_booking_id and status = 'created';
  return jsonb_build_object('ok', true, 'released', v_released, 'status', 'abandoned');
end;
$$;
revoke all on function public.release_booking_after_failed_payment(uuid) from public, anon, authenticated;
grant execute on function public.release_booking_after_failed_payment(uuid) to service_role;

-- 5. Settings. `licence_flow` holds the copy and the CRM mapping (everything the spec leaves open is configurable).
insert into public.app_settings (key, value)
values ('licence_flow', '{"collect_preferences": false}'::jsonb)
on conflict (key) do nothing;
