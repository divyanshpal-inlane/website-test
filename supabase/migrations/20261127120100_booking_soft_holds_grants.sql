-- Phase 3 follow-up: the hold expiry helper is only meant for the cron job
-- (which runs as the database owner). Stop PostgREST exposing it to browsers.
revoke all on function public._expire_slot_holds() from public, anon, authenticated;
