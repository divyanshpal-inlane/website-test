-- Apply before deploying the funnel functions. No changes to analytics or payment records.
begin;
create table if not exists public.funnel_crm_pickups (
  lead_id uuid primary key references public.funnel_leads(id) on delete cascade,
  label text not null check (length(btrim(label)) between 1 and 500),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  selected_at timestamptz not null
);
alter table public.funnel_crm_pickups enable row level security;
revoke all on public.funnel_crm_pickups from public, anon, authenticated;
grant select, insert, update on public.funnel_crm_pickups to service_role;

-- Late completions cannot replace a newer selection. The client never chooses a lead ID.
create or replace function public.save_funnel_crm_pickup(
  p_session uuid, p_label text, p_lat double precision, p_lng double precision, p_selected_ms bigint
) returns void language sql security invoker set search_path = '' as $$
  insert into public.funnel_crm_pickups as current_pin (lead_id,label,latitude,longitude,selected_at)
  select s.lead_id, btrim(p_label), p_lat, p_lng,
    case when abs(p_selected_ms::numeric - extract(epoch from now()) * 1000) <= 300000
      then least(to_timestamp(p_selected_ms / 1000.0), now()) else now() end
  from public.lead_sessions s
  where s.client_session_id = p_session and s.lead_id is not null
  on conflict (lead_id) do update set label=excluded.label, latitude=excluded.latitude,
    longitude=excluded.longitude, selected_at=excluded.selected_at
  where current_pin.selected_at < excluded.selected_at;
$$;
revoke all on function public.save_funnel_crm_pickup(uuid,text,double precision,double precision,bigint) from public, anon, authenticated;
grant execute on function public.save_funnel_crm_pickup(uuid,text,double precision,double precision,bigint) to service_role;

-- Preserve the original pin on legacy priority holds even if the visitor searches again.
alter table public.funnel_priority_holds
  add column if not exists latitude double precision,
  add column if not exists longitude double precision;
commit;
