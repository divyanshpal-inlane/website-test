-- Keep the newest pickup selection. A completion outside the accepted clock
-- window is ignored, not restamped as a new selection. No data backfill.
create or replace function public.save_funnel_crm_pickup(
  p_session uuid, p_label text, p_lat double precision, p_lng double precision, p_selected_ms bigint
) returns void language sql security invoker set search_path = '' as $$
  insert into public.funnel_crm_pickups as current_pin (lead_id, label, latitude, longitude, selected_at)
  select s.lead_id, btrim(p_label), p_lat, p_lng,
    least(to_timestamp(p_selected_ms / 1000.0), now())
  from public.lead_sessions s
  where s.client_session_id = p_session and s.lead_id is not null
    and abs(p_selected_ms::numeric - extract(epoch from now()) * 1000) <= 300000
  on conflict (lead_id) do update set label = excluded.label, latitude = excluded.latitude,
    longitude = excluded.longitude, selected_at = excluded.selected_at
  where current_pin.selected_at < excluded.selected_at;
$$;
revoke all on function public.save_funnel_crm_pickup(uuid,text,double precision,double precision,bigint) from public, anon, authenticated;
grant execute on function public.save_funnel_crm_pickup(uuid,text,double precision,double precision,bigint) to service_role;
