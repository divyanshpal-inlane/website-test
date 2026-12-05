-- Phase 4: Down Payment (DP) flow and the instructor shortage database.
--
-- A "shortage" is a genuine instance where we cannot assign an instructor for a customer's COMPLETE course:
--   NO_ACTIVE_INSTRUCTOR      inside the white (serviceable) zone, but no active instructor covers the point
--   COURSE_ASSIGNMENT_FAILED  instructors serve the point, but the class scheduler returned ok=false for the full course
-- Every genuine instance is recorded here, whether or not the customer ever pays. Payment and CRM-lead state are kept
-- separately. Records are never deleted or overwritten by a later, genuinely separate request.
--
-- Additive only: three new tables. Nothing existing is altered. Server-only (RLS on, no anon/authenticated access).
-- The earlier funnel_priority_holds / funnel_priority_hold_preferences tables (empty, feature never switched on) are
-- left in place and are no longer used by the DP flow.

create table if not exists public.funnel_instructor_shortages (
  id                         uuid primary key default gen_random_uuid(),

  -- who
  client_session_id          uuid not null,
  lead_id                    uuid null references public.funnel_leads (id) on delete set null,
  contact_name               text null,
  contact_email              text null,
  phone_normalized           text null,

  -- why
  shortage_reason            text not null check (shortage_reason in ('NO_ACTIVE_INSTRUCTOR', 'COURSE_ASSIGNMENT_FAILED')),
  algorithm_flag             text null,      -- e.g. 'scheduler.ok=false:INSUFFICIENT_SLOTS' (null for NO_ACTIVE_INSTRUCTOR)
  algorithm_result           jsonb null,     -- the scheduler's reason + detail, or the zone check for the no-instructor case

  -- where
  location_label             text null,
  area_id                    text null,
  area_name                  text null,
  latitude                   numeric(9, 6) null,
  longitude                  numeric(9, 6) null,
  zone_check                 jsonb null,     -- {inWhiteZone, serviceable, eligibleInstructorCount}

  -- what they wanted (price/name/lessons are a snapshot read from the courses table at the time)
  course_id                  uuid null,
  course_name                text null,
  course_price               numeric(10, 2) null,
  course_lessons             integer null,
  availability_requirements  jsonb null,     -- the original request (start date, preferred times, licence answers)
  licence                    jsonb null,     -- {hasFourWheelerDl, twoWheelerLicenseState}

  -- instructors (where known)
  eligible_instructor_count  integer null,
  instructors                jsonb null,     -- [{id, name}] serving the point (empty for NO_ACTIVE_INSTRUCTOR)

  -- what they told us on the preference page
  preferences                jsonb null,
  preferences_submitted_at   timestamptz null,
  follow_up_note             text null,
  additional_note            text null,

  -- the down payment (status is independent of the CRM lead)
  dp_amount                  numeric(10, 2) not null check (dp_amount > 0),
  dp_currency                text not null default 'INR',
  payment_status             text not null default 'not_started'
    check (payment_status in ('not_started', 'pending', 'paid', 'failed', 'cancelled', 'refunded')),
  payment_id                 text null,
  payment_order_id           text null,
  paid_at                    timestamptz null,

  -- the CRM lead (status is independent of the payment)
  cratio_status              text not null default 'not_attempted'
    check (cratio_status in ('not_attempted', 'pending', 'sent', 'failed', 'disabled', 'not_configured')),
  cratio_lead_id             text null,
  cratio_response            jsonb null,
  cratio_attempts            integer not null default 0,
  cratio_sent_at             timestamptz null,

  -- record lifecycle and de-duplication
  status                     text not null default 'open' check (status in ('open', 'paid', 'declined', 'expired')),
  request_fingerprint        text not null,  -- same request => same open record (see dpFlow.shortageFingerprint)
  occurrences                integer not null default 1,
  first_seen_at              timestamptz not null default now(),
  last_seen_at               timestamptz not null default now(),
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);

-- A retry of the same request refreshes the open record; it never creates a second one.
create unique index if not exists funnel_instructor_shortages_one_open
  on public.funnel_instructor_shortages (client_session_id, shortage_reason, request_fingerprint)
  where status = 'open';

create index if not exists funnel_instructor_shortages_lead_idx   on public.funnel_instructor_shortages (lead_id);
create index if not exists funnel_instructor_shortages_area_idx   on public.funnel_instructor_shortages (area_id);
create index if not exists funnel_instructor_shortages_reason_idx on public.funnel_instructor_shortages (shortage_reason, created_at desc);
create index if not exists funnel_instructor_shortages_created_idx on public.funnel_instructor_shortages (created_at desc);

-- One row per payment order, holding everything the gateway told us.
create table if not exists public.funnel_dp_payments (
  id                  uuid primary key default gen_random_uuid(),
  shortage_id         uuid not null references public.funnel_instructor_shortages (id) on delete restrict,
  client_session_id   uuid not null,
  lead_id             uuid null references public.funnel_leads (id) on delete set null,
  gateway             text not null default 'razorpay',
  mode                text not null check (mode in ('test', 'live')),
  order_id            text not null unique,
  payment_id          text null,
  amount              numeric(10, 2) not null check (amount > 0),
  currency            text not null default 'INR',
  status              text not null default 'created'
    check (status in ('created', 'authorized', 'captured', 'failed', 'cancelled', 'refunded')),
  method              text null,
  failure_code        text null,
  failure_description text null,
  failure_reason      text null,
  raw_order           jsonb null,
  raw_payment         jsonb null,
  attempts            integer not null default 0,
  paid_at             timestamptz null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- A shortage can be paid for once, and a gateway payment id can belong to one row.
create unique index if not exists funnel_dp_payments_one_captured
  on public.funnel_dp_payments (shortage_id) where status = 'captured';
create unique index if not exists funnel_dp_payments_payment_id_uniq
  on public.funnel_dp_payments (payment_id) where payment_id is not null;
create index if not exists funnel_dp_payments_shortage_idx on public.funnel_dp_payments (shortage_id);

-- Append-only audit trail of everything that happened to a payment (created, cancelled, failed, captured, duplicate
-- callbacks, verification failures). Never updated.
create table if not exists public.funnel_dp_payment_events (
  id           bigint generated always as identity primary key,
  shortage_id  uuid not null references public.funnel_instructor_shortages (id) on delete restrict,
  payment_id   uuid null references public.funnel_dp_payments (id) on delete restrict,
  event_type   text not null,
  detail       jsonb null,
  created_at   timestamptz not null default now()
);
create index if not exists funnel_dp_payment_events_shortage_idx on public.funnel_dp_payment_events (shortage_id, id);

alter table public.funnel_instructor_shortages enable row level security;
alter table public.funnel_dp_payments enable row level security;
alter table public.funnel_dp_payment_events enable row level security;
revoke all on public.funnel_instructor_shortages from anon, authenticated;
revoke all on public.funnel_dp_payments from anon, authenticated;
revoke all on public.funnel_dp_payment_events from anon, authenticated;
