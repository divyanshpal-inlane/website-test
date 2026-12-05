-- When the visitor would like Sales to call (a window they pick after their callback request is noted). Additive.
alter table public.funnel_callback_requests add column if not exists preferred_time text null;
alter table public.funnel_callback_requests add column if not exists preferred_time_at timestamptz null;
alter table public.funnel_callback_requests drop constraint if exists funnel_callback_requests_preferred_time_check;
alter table public.funnel_callback_requests add constraint funnel_callback_requests_preferred_time_check
  check (preferred_time is null or preferred_time in ('morning', 'afternoon', 'evening', 'anytime'));
