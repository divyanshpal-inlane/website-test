-- Which 4-wheeler licence the learner told us they hold when they bought on the website: 'dl', 'll' or 'none'.
-- The learner app uses it to pick the right step 3 of the funnel onboarding (upload the DL / upload the LL / fill the LL
-- application). Additive and nullable: every existing row, and every Sales-origin enrollment, stays NULL and keeps the
-- behaviour it has today (the learner app falls back to Learner.has_a_DL when this is NULL).
alter table public.enrollment
  add column if not exists funnel_licence_status text;

alter table public.enrollment drop constraint if exists enrollment_funnel_licence_status_check;
alter table public.enrollment
  add constraint enrollment_funnel_licence_status_check
  check (funnel_licence_status is null or funnel_licence_status in ('dl', 'll', 'none'));
