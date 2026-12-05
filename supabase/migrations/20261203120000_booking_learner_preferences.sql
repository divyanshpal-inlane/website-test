-- The learner's own scheduling preferences (the same fields as the learner app's onboarding: start date, comfortable
-- days/3-hour windows, two-hour days) that the held plan was built from. Additive only.
alter table public.booking add column if not exists learner_preferences jsonb;
