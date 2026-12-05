-- Cratio lead drafts: one JSON "draft" per phone number, kept up to date as the visitor moves through the funnel.
-- A lead is created in Cratio only when the journey ENDS (payment, down payment, thank-you page, a callback request, or the
-- visitor going quiet). Additive. This migration only stores drafts (SHADOW mode): nothing here calls Cratio.
create table if not exists public.funnel_lead_drafts (
  phone10          text primary key,
  lead_id          uuid null references public.funnel_leads (id) on delete set null,
  schema_version   integer not null default 1,
  draft            jsonb not null default '{}'::jsonb,
  -- draft: journey still open · ready: it ended, a lead should be sent · excluded: never a lead (outside the activation zone)
  -- sending / sent / failed / unclear: used by the sender once it exists
  state            text not null default 'draft' check (state in ('draft', 'ready', 'excluded', 'sending', 'sent', 'failed', 'unclear')),
  end_reason       text null check (end_reason is null or end_reason in ('booking_paid', 'dp_paid', 'callback_requested', 'thank_you', 'abandoned')),
  ended_at         timestamptz null,
  last_activity_at timestamptz null,
  payload          jsonb null,          -- the Cratio record the sender would send (shadow) / last sent
  payload_hash     text null,
  cratio_form_id   text null,           -- the Cratio lead id, once created
  attempts         integer not null default 0,
  last_error       text null,
  history          jsonb not null default '[]'::jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists funnel_lead_drafts_state_idx on public.funnel_lead_drafts (state, last_activity_at);
create index if not exists funnel_lead_drafts_lead_idx on public.funnel_lead_drafts (lead_id);
alter table public.funnel_lead_drafts enable row level security;
revoke all on public.funnel_lead_drafts from anon, authenticated;

-- Settings. mode: off | shadow (build drafts, send nothing) | live (reserved for the sender; today it behaves like shadow).
-- Leads created before enabled_from are never drafted. stages / lead_source stay empty until Sales confirms the names.
insert into public.app_settings (key, value)
values (
  'cratio_lead_sync',
  jsonb_build_object(
    'mode', 'shadow',
    'wait_minutes', 60,
    'enabled_from', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'labels', '{}'::jsonb,
    'stages', '{}'::jsonb,
    'lead_source', null
  )
)
on conflict (key) do nothing;
