-- Cratio lead drafts: five more ways a journey can end, so EVERY visitor who gave a name and phone becomes a lead, and Sales can
-- tell where each one stopped.
--   left_early      left right after sign-up, before the licence question
--   left_at_payment reached the payment page and left
--   slots_taken     the chosen slots were taken and they did not come back
--   dp_not_paid     was offered the down payment and did not pay it
--   outside_area    the place is outside our service area
-- Additive: the existing values stay valid.
alter table public.funnel_lead_drafts drop constraint if exists funnel_lead_drafts_end_reason_check;
alter table public.funnel_lead_drafts
  add constraint funnel_lead_drafts_end_reason_check
  check (end_reason is null or end_reason in ('booking_paid', 'dp_paid', 'callback_requested', 'no_slot', 'expert_requested', 'payment_failed', 'thank_you', 'abandoned', 'left_early', 'left_at_payment', 'slots_taken', 'dp_not_paid', 'outside_area'));
