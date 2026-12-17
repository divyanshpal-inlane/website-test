-- "I'll get my own LL" is a callback (additive: the existing reasons are unchanged).
alter table public.funnel_callback_requests drop constraint if exists funnel_callback_requests_reason_check;
alter table public.funnel_callback_requests
  add constraint funnel_callback_requests_reason_check
  check (reason in ('no_4w_no_2w', '2w_other_state', 'no_preferred_slot', 'own_ll'));
