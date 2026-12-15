-- Isolated website funnel verification. Never store a plaintext contact or OTP.
create table public.funnel_contact_otp (
  session_id uuid not null,
  channel text not null check (channel in ('phone', 'email')),
  destination_hash text not null,
  challenge_id uuid not null,
  code_hash text,
  attempts smallint not null default 0,
  sent_at timestamptz not null default now(),
  expires_at timestamptz not null,
  verified_until timestamptz,
  primary key (session_id, channel)
);
alter table public.funnel_contact_otp enable row level security;
revoke all on table public.funnel_contact_otp from public, anon, authenticated;
grant select, insert, update, delete on table public.funnel_contact_otp to service_role;
create index funnel_contact_otp_expiry_idx on public.funnel_contact_otp (expires_at);

create table public.funnel_contact_otp_limits (
  bucket text not null,
  window_start timestamptz not null,
  attempts integer not null,
  primary key (bucket, window_start)
);
alter table public.funnel_contact_otp_limits enable row level security;
revoke all on table public.funnel_contact_otp_limits from public, anon, authenticated;
grant select, insert, update, delete on table public.funnel_contact_otp_limits to service_role;

create function public.issue_funnel_contact_otp(p_session uuid, p_channel text, p_destination_hash text, p_challenge uuid, p_code_hash text, p_ip_hash text)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare used integer;
begin
  insert into public.funnel_contact_otp_limits as limits (bucket, window_start, attempts)
  values ('ip:' || p_ip_hash, date_trunc('hour',now()), 1)
  on conflict (bucket,window_start) do update set attempts=limits.attempts+1 where limits.attempts<20
  returning attempts into used;
  if used is null then return false; end if;
  insert into public.funnel_contact_otp_limits as limits (bucket, window_start, attempts)
  values ('contact:' || p_destination_hash, date_trunc('hour',now()), 1)
  on conflict (bucket,window_start) do update set attempts=limits.attempts+1 where limits.attempts<5
  returning attempts into used;
  if used is null then return false; end if;
  insert into public.funnel_contact_otp (session_id, channel, destination_hash, challenge_id, code_hash, expires_at)
  values (p_session, p_channel, p_destination_hash, p_challenge, p_code_hash, now() + interval '5 minutes')
  on conflict (session_id, channel) do update set
    destination_hash=excluded.destination_hash, challenge_id=excluded.challenge_id,
    code_hash=excluded.code_hash, attempts=0, sent_at=now(), expires_at=excluded.expires_at, verified_until=null
  where funnel_contact_otp.sent_at <= now() - interval '60 seconds';
  return found;
end $$;

create function public.verify_funnel_contact_otp(p_session uuid, p_channel text, p_destination_hash text, p_challenge uuid, p_code_hash text)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare verified boolean;
begin
  if exists (select 1 from public.funnel_contact_otp where session_id=p_session and channel=p_channel
        and destination_hash=p_destination_hash and challenge_id=p_challenge and verified_until > now()) then
    return true;
  end if;
  update public.funnel_contact_otp set attempts=attempts+1,
    verified_until=case when code_hash=p_code_hash then now() + interval '12 hours' end,
    code_hash=case when code_hash=p_code_hash then null else code_hash end
  where session_id=p_session and channel=p_channel and destination_hash=p_destination_hash and challenge_id=p_challenge
    and code_hash is not null and attempts<5 and expires_at>now()
  returning verified_until is not null into verified;
  return coalesce(verified,false);
end $$;
revoke all on function public.issue_funnel_contact_otp(uuid,text,text,uuid,text,text), public.verify_funnel_contact_otp(uuid,text,text,uuid,text) from public, anon, authenticated;
grant execute on function public.issue_funnel_contact_otp(uuid,text,text,uuid,text,text), public.verify_funnel_contact_otp(uuid,text,text,uuid,text) to service_role;

-- Bound storage lifetime without touching other OTP or funnel records.
select cron.schedule('funnel-contact-otp-cleanup', '17 3 * * *',
  $cleanup$
    delete from public.funnel_contact_otp where greatest(expires_at, coalesce(verified_until, expires_at)) < now() - interval '1 day';
    delete from public.funnel_contact_otp_limits where window_start < now() - interval '1 day';
  $cleanup$);
