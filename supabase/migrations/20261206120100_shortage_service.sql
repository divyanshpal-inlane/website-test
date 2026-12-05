-- Which journey a down-payment request belongs to. Additive and nullable (older requests stay NULL).
-- 'CLASSES_ONLY'    a 4W licence holder (LL or DL) buying classes: the original down-payment path
-- 'CLASSES_AND_RTO' "RTO + Class" for a learner with no 4W licence: the down payment, no class scheduling
alter table public.funnel_instructor_shortages add column if not exists service text;
alter table public.funnel_instructor_shortages drop constraint if exists funnel_shortages_service_check;
alter table public.funnel_instructor_shortages
  add constraint funnel_shortages_service_check check (service is null or service in ('CLASSES_ONLY', 'CLASSES_AND_RTO'));
