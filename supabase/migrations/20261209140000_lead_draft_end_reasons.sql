-- Cratio lead drafts: three more ways a journey can end, so a lead is also made when we could not serve the visitor.
--   no_slot          the schedule step could not offer a schedule (no slot, or none from the chosen start date)
--   expert_requested the visitor asked to talk to an expert
--   payment_failed   a payment failed or was cancelled
-- Additive: the existing values stay valid. The drafts only exist in shadow mode (nothing is sent to Cratio).
alter table public.funnel_lead_drafts drop constraint if exists funnel_lead_drafts_end_reason_check;
alter table public.funnel_lead_drafts
  add constraint funnel_lead_drafts_end_reason_check
  check (end_reason is null or end_reason in ('booking_paid', 'dp_paid', 'callback_requested', 'no_slot', 'expert_requested', 'payment_failed', 'thank_you', 'abandoned'));
