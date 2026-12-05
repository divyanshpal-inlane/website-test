-- 20261120120000_price_gate_experiment.sql
-- Phase 2 — gated pricing & price-unlock lead capture.
--
-- STATUS: WRITTEN, NOT APPLIED. Applying this to production requires explicit
-- approval. Until it is applied, the gated variant cannot assign sessions and
-- the kill switch (app_settings.pricing_experiment.enabled = false) keeps every
-- visitor on open pricing, which is the current production behaviour.
--
-- Additive and re-appliable. No column is dropped, renamed or retyped, no row
-- is updated, no grant or policy is changed.
--
-- Why each change exists:
--   * lead_sessions.experiment_variant — the persisted A/B assignment for a
--     browsing session. Written once, server-side, so a refresh can never
--     re-randomise a visitor. Nullable: sessions created before the experiment
--     simply have no variant until they next hit the booking config.
--   * lead_sessions.experiment_key / experiment_assigned_at — audit trail for
--     the assignment, so a later change of experiment key is traceable.
--   * funnel_leads.phone_verified_at — keeps verification status separate from
--     lead-capture status. Phase 2 never sets it (no OTP at capture); the
--     booking-stage OTP phase will.

-- ---------------------------------------------------------------------------
-- lead_sessions: experiment assignment
-- ---------------------------------------------------------------------------
alter table public.lead_sessions
  add column if not exists experiment_key         text        null,
  add column if not exists experiment_variant     text        null,
  add column if not exists experiment_assigned_at timestamptz null;

comment on column public.lead_sessions.experiment_variant is
  'A/B variant for this session: control (open pricing) | gated (prices locked until lead capture). Server-assigned from a hash of experiment_key + client_session_id, written once.';
comment on column public.lead_sessions.experiment_key is
  'Salt used for the deterministic assignment (app_settings.pricing_experiment.experiment_key) at the time the variant was written.';
comment on column public.lead_sessions.experiment_assigned_at is
  'When experiment_variant was written.';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'lead_sessions_experiment_variant_check'
  ) then
    alter table public.lead_sessions
      add constraint lead_sessions_experiment_variant_check
      check (experiment_variant is null or experiment_variant in ('control', 'gated'));
  end if;
end $$;

create index if not exists idx_lead_sessions_experiment_variant
  on public.lead_sessions (experiment_key, experiment_variant);

-- ---------------------------------------------------------------------------
-- funnel_leads: verification status, kept separate from capture status
-- ---------------------------------------------------------------------------
alter table public.funnel_leads
  add column if not exists phone_verified_at timestamptz null;

comment on column public.funnel_leads.phone_verified_at is
  'When the mobile number was verified by OTP. NULL means captured but not verified. Lead capture never implies verification.';

-- ---------------------------------------------------------------------------
-- Kill switch / allocation row. Default is OFF with 0% gated, so applying this
-- migration changes no visitor's experience.
-- ---------------------------------------------------------------------------
insert into public.app_settings (key, value, description)
values (
  'pricing_experiment',
  '{"enabled": false, "gated_percent": 0, "experiment_key": "pricing_gate_v1"}'::jsonb,
  'Phase 2 gated-pricing A/B test. enabled=false is the kill switch (everyone sees open pricing). gated_percent is the share of new sessions assigned to the gated variant (0-100). Changing experiment_key re-randomises future assignments.'
)
on conflict (key) do nothing;
