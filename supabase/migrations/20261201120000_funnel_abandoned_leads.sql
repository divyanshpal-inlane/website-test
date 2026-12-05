-- Funnel visitors who gave their details but did not pay: bookkeeping for the one-time Cratio send.
-- Additive only. The job (edge function funnel-abandoned-leads) is OFF until app_settings.funnel_abandon is enabled.
alter table public.funnel_leads
  add column if not exists abandoned_cratio_status text,
  add column if not exists abandoned_cratio_attempts integer not null default 0,
  add column if not exists abandoned_cratio_at timestamptz,
  add column if not exists abandoned_cratio_response jsonb;

alter table public.funnel_leads drop constraint if exists funnel_leads_abandoned_cratio_status_check;
alter table public.funnel_leads add constraint funnel_leads_abandoned_cratio_status_check
  check (abandoned_cratio_status is null or abandoned_cratio_status in ('pending', 'sent', 'failed'));

create index if not exists funnel_leads_abandon_candidates_idx
  on public.funnel_leads (last_activity_at)
  where abandoned_cratio_status is null or abandoned_cratio_status = 'failed';

insert into public.app_settings (key, value)
values ('funnel_abandon', '{"enabled": false, "wait_minutes": 30, "cratio_enabled": true}'::jsonb)
on conflict (key) do nothing;
