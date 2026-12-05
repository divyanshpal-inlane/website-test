-- Priority hold (PRD Phase 6): a customer who cannot find a preferred slot tells us the days and times
-- that would work, pays a refundable deposit, and the team books the class by phone.
--
-- Additive only: two new tables and one view. Nothing existing is altered. Server-only (RLS on, no
-- anon/authenticated access): the browser reaches these rows only through the `priority-hold` function.
--
-- NOT applied anywhere yet. Dry-run first (begin ... rollback), then apply, then log in DB_change.md.

create table if not exists public.funnel_priority_holds (
  id                 uuid primary key default gen_random_uuid(),
  lead_id            uuid null references public.funnel_leads (id) on delete set null,
  client_session_id  uuid not null,
  course_id          uuid not null,

  -- copies, so the money record stays meaningful even if the lead row is ever removed
  phone_normalized   text not null,
  contact_name       text null,
  contact_email      text null,
  locality           text null,

  status             text not null default 'preferences_saved'
    check (status in ('preferences_saved', 'payment_pending', 'paid', 'declined', 'booked', 'refund_pending', 'refunded', 'expired')),

  -- what the customer tried on the schedule page before giving up (traceability only)
  flexible           boolean not null default false,
  has_four_wheeler_dl boolean null,
  attempted_start_date date null,
  attempted_times    text null,

  -- the deposit (amount is always set by the server from app_settings.priority_hold)
  amount             numeric(10, 2) not null check (amount > 0),
  currency           text not null default 'INR',
  payment_mode       text null check (payment_mode in ('test', 'live')),
  gateway_order_id   text null,
  gateway_payment_id text null,
  paid_at            timestamptz null,

  -- the CRM lead created after payment
  cratio_sync_status text null,
  cratio_note        text null,

  -- refund bookkeeping (the refund itself is done by the team)
  refund_status      text not null default 'none' check (refund_status in ('none', 'requested', 'refunded')),
  refund_amount      numeric(10, 2) null,
  ops_note           text null,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- One open request per session and course: re-submitting replaces the preferences, never duplicates.
create unique index if not exists funnel_priority_holds_one_open_per_session_course
  on public.funnel_priority_holds (client_session_id, course_id)
  where status in ('preferences_saved', 'payment_pending');

create unique index if not exists funnel_priority_holds_gateway_order_uniq
  on public.funnel_priority_holds (gateway_order_id)
  where gateway_order_id is not null;

create index if not exists funnel_priority_holds_lead_idx on public.funnel_priority_holds (lead_id);
create index if not exists funnel_priority_holds_status_idx on public.funnel_priority_holds (status, created_at desc);

-- One row per (day, time band) the customer selected: the demand signal for supply shortages.
create table if not exists public.funnel_priority_hold_preferences (
  id                bigint generated always as identity primary key,
  priority_hold_id  uuid not null references public.funnel_priority_holds (id) on delete cascade,
  day_of_week       smallint not null check (day_of_week between 0 and 6),   -- Sunday = 0 (as in the learner app)
  time_slot         text not null check (time_slot in ('5-6', '6-9', '9-12', '12-15', '15-18', '18-21', '21-23')),
  unique (priority_hold_id, day_of_week, time_slot)
);

create index if not exists funnel_priority_hold_prefs_slot_idx
  on public.funnel_priority_hold_preferences (day_of_week, time_slot);

alter table public.funnel_priority_holds enable row level security;
alter table public.funnel_priority_hold_preferences enable row level security;
revoke all on public.funnel_priority_holds from anon, authenticated;
revoke all on public.funnel_priority_hold_preferences from anon, authenticated;

-- Demand by day and time band. Flexible requests are counted separately (they select every slot, which
-- would otherwise swamp the per-slot picture).
create or replace view public.funnel_supply_shortage_demand as
select
  h.course_id,
  p.day_of_week,
  p.time_slot,
  count(*)                                          as requests,
  count(*) filter (where h.status = 'paid')         as paid_requests
from public.funnel_priority_holds h
join public.funnel_priority_hold_preferences p on p.priority_hold_id = h.id
where h.flexible = false
group by h.course_id, p.day_of_week, p.time_slot;

revoke all on public.funnel_supply_shortage_demand from anon, authenticated;

-- Feature switch and deposit amount. OFF until the owner turns it on. The CRM lead is a second,
-- separate switch (cratio_enabled) so no real CRM lead is created by accident.
insert into public.app_settings (key, value, description)
values (
  'priority_hold',
  '{"enabled": false, "amount": 1000, "cratio_enabled": false}'::jsonb,
  'Priority hold (no preferred slot): enabled shows the button and takes the deposit; amount is the deposit in rupees; cratio_enabled creates the CRM lead after payment (keep false while testing).'
)
on conflict (key) do nothing;
