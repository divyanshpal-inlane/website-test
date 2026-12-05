-- Two additions for the "no 4W licence" branches of the booking funnel. Additive only.
--
-- 1. booking.two_wheeler_answer: what the customer said to "Do you have a 2W LL/DL?" (and, when asked, "same state?").
--    Kept apart from every 4W field on purpose: 2W and 4W licence statuses are separate facts. Shape:
--    {"has": true|false, "sameState": true|false|null}. NULL = not asked (older bookings, LL holders).
alter table public.booking add column if not exists two_wheeler_answer jsonb;

-- 2. funnel_callback_requests: a visitor whose answers end in "our Sales team calls you back" (no booking is made).
--    One row per (session, reason); asking again is harmless. Server-only (RLS on, no anon access). This is the
--    record Sales works from until the CRM lead is wired in (see _shared/cratioAnchors.ts).
create table if not exists public.funnel_callback_requests (
  id uuid primary key default gen_random_uuid(),
  client_session_id uuid not null,
  lead_id uuid null references public.funnel_leads (id) on delete set null,
  reason text not null check (reason in ('no_4w_no_2w', '2w_other_state')),
  answers jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open', 'called', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists funnel_callback_requests_session_reason_uidx
  on public.funnel_callback_requests (client_session_id, reason);
create index if not exists funnel_callback_requests_lead_idx on public.funnel_callback_requests (lead_id);
alter table public.funnel_callback_requests enable row level security;
revoke all on public.funnel_callback_requests from anon, authenticated;
