-- Let the server match the OTP lifetime to an approved channel template.
-- Retain the original issue function and its cooldown/limit behavior.
create function public.issue_funnel_contact_otp_with_ttl(
  p_session uuid, p_channel text, p_destination_hash text, p_challenge uuid,
  p_code_hash text, p_ip_hash text, p_lifetime_seconds integer
) returns boolean language plpgsql set search_path = public, pg_temp as $$
begin
  if p_lifetime_seconds is null or p_lifetime_seconds not between 60 and 600 then
    raise exception 'Invalid verification lifetime';
  end if;
  if not public.issue_funnel_contact_otp(p_session,p_channel,p_destination_hash,p_challenge,p_code_hash,p_ip_hash) then
    return false;
  end if;
  update public.funnel_contact_otp set expires_at=now() + make_interval(secs => p_lifetime_seconds)
  where session_id=p_session and channel=p_channel and challenge_id=p_challenge;
  return found;
end $$;
revoke all on function public.issue_funnel_contact_otp_with_ttl(uuid,text,text,uuid,text,text,integer) from public, anon, authenticated;
grant execute on function public.issue_funnel_contact_otp_with_ttl(uuid,text,text,uuid,text,text,integer) to service_role;
