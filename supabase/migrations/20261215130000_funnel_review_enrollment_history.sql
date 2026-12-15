-- Allow history for down-payment requests, which have an enrollment but no booking.
alter table public.funnel_review_decisions
  add column enrollment_id uuid,
  alter column booking_id drop not null,
  add constraint funnel_review_decisions_one_request
    check (num_nonnulls(booking_id, enrollment_id) = 1);

create index funnel_review_decisions_enrollment_idx
  on public.funnel_review_decisions (enrollment_id) where enrollment_id is not null;
create index funnel_review_decisions_latest_idx
  on public.funnel_review_decisions (booking_id, enrollment_id, decided_at desc, id desc);

-- One summary per request. Filters/pagination are applied to this result,
-- never to the raw events before choosing the latest decision.
create view public.funnel_review_latest_decisions
with (security_invoker = true) as
select distinct on (booking_id, enrollment_id)
  id, booking_id, enrollment_id, learner_id, course_id, decision,
  reason, decided_by, source, decided_at
from public.funnel_review_decisions
order by booking_id, enrollment_id, decided_at desc, id desc;

revoke all on public.funnel_review_latest_decisions from public, anon, authenticated;
grant select on public.funnel_review_latest_decisions to service_role;

-- Only recover decisions for which a time is still recorded. A cleared
-- resubmission marker cannot tell us when or why the previous rejection happened.
insert into public.funnel_review_decisions
  (enrollment_id, learner_id, course_id, decision, reason, source, decided_at)
select e.id, e.learner_id, e.course_id, d.decision, d.reason, 'backfill', d.decided_at
from public.enrollment e
cross join lateral (values
  ('approved', null::text, e.funnel_review_approved_at),
  ('rejected', e.licence_resubmission_reason, e.licence_resubmission_requested_at)
) d (decision, reason, decided_at)
where d.decided_at is not null
  and (d.decision = 'approved' or e.funnel_review_approved_at is null)
  and exists (select 1 from public.funnel_dp_payments p
              where p.enrollment_id = e.id and p.status = 'captured');
