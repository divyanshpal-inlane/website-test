-- Ops decisions on funnel requests ("Schedule management > Funnel requests"): one row per Approve / Reject click.
-- Additive. Written by the review-booking edge function (service role); read by its "history" action. No anon access.
create table if not exists funnel_review_decisions (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null references booking(id) on delete cascade,
  learner_id  uuid,
  course_id   uuid,
  decision    text not null check (decision in ('approved', 'rejected')),
  reason      text,                       -- the Ops reason (rejections)
  decided_by  text,                       -- the admin's email or phone
  source      text not null default 'ops' check (source in ('ops', 'backfill')),
  decided_at  timestamptz not null default now()
);
create index if not exists funnel_review_decisions_booking_idx on funnel_review_decisions (booking_id, decided_at desc);
create index if not exists funnel_review_decisions_decided_idx on funnel_review_decisions (decided_at desc);
alter table funnel_review_decisions enable row level security;
revoke all on funnel_review_decisions from anon, authenticated;

-- History from before this table: a booking whose lessons are live was approved (decision time = last booking update);
-- an open rejection marker on a funnel enrollment is a rejection (time and reason as recorded there).
insert into funnel_review_decisions (booking_id, learner_id, course_id, decision, source, decided_at)
select b.id, b.learner_id, b.course_id, 'approved', 'backfill', b.updated_at
from booking b
where b.status in ('confirmed', 'payment_completed')
  and exists (select 1 from "Schedule" s where s.booking_id = b.id and s.status not in ('tentative', 'cancelled'))
  and not exists (select 1 from funnel_review_decisions d where d.booking_id = b.id);

insert into funnel_review_decisions (booking_id, learner_id, course_id, decision, reason, source, decided_at)
select b.id, e.learner_id, e.course_id, 'rejected', e.licence_resubmission_reason, 'backfill', e.licence_resubmission_requested_at
from enrollment e
join booking b on b.learner_id = e.learner_id and b.course_id = e.course_id and b.status in ('confirmed', 'payment_completed')
where e.acquired_via_funnel = true and e.licence_resubmission_requested_at is not null
  and not exists (select 1 from funnel_review_decisions d where d.booking_id = b.id);
