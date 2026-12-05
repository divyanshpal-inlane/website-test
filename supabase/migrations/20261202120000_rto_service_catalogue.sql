-- Dynamic service selection (Classes only / Classes + RTO / RTO only) with a configurable RTO service catalogue.
-- Additive only. The RTO service catalogue IS the existing `booking_addons` table (code, name, description, price,
-- active, sort_order; linked from course_addons / enrollment_addons / booking.addon_ids and read by Operations),
-- so it is extended, not duplicated.

alter table public.booking_addons
  add column if not exists vehicle_type text,
  add column if not exists service_category text,
  add column if not exists requires_ll boolean not null default false,
  add column if not exists required_ll_vehicle_type text,
  add column if not exists requires_same_state_ll boolean not null default false,
  add column if not exists requires_migration boolean not null default false,
  add column if not exists bundles_ll boolean not null default false,
  add column if not exists price_is_placeholder boolean not null default false,
  add column if not exists eligibility_note text;

alter table public.booking_addons drop constraint if exists booking_addons_vehicle_type_check;
alter table public.booking_addons add constraint booking_addons_vehicle_type_check
  check (vehicle_type is null or vehicle_type in ('2W', '4W'));
alter table public.booking_addons drop constraint if exists booking_addons_service_category_check;
alter table public.booking_addons add constraint booking_addons_service_category_check
  check (service_category is null or service_category in
    ('LEARNING_LICENSE', 'LL_TO_DL', 'DRIVING_LICENSE', 'STATE_MIGRATION', 'ADDRESS_MIGRATION'));
alter table public.booking_addons drop constraint if exists booking_addons_required_ll_vehicle_type_check;
alter table public.booking_addons add constraint booking_addons_required_ll_vehicle_type_check
  check (required_ll_vehicle_type is null or required_ll_vehicle_type in ('2W', '4W'));

-- The four services that already exist (real prices, left exactly as they are).
update public.booking_addons set vehicle_type = '2W', service_category = 'LL_TO_DL', bundles_ll = true
  where code = 'rto_2w_ll_dl';
update public.booking_addons set vehicle_type = '2W', service_category = 'DRIVING_LICENSE', requires_ll = true,
  required_ll_vehicle_type = '2W', requires_same_state_ll = true, requires_migration = false
  where code = 'rto_2w_dl';
update public.booking_addons set vehicle_type = '4W', service_category = 'LL_TO_DL', bundles_ll = true
  where code = 'rto_4w_ll_dl';
-- DL address change (other state -> Karnataka): the migration service, for either vehicle.
update public.booking_addons set vehicle_type = null, service_category = 'STATE_MIGRATION'
  where code = 'rto_dl_address_change';

-- New services. PLACEHOLDER prices (not approved commercial prices); inactive until the owner approves prices, and
-- only visible to the new flow when app_settings.rto_rules.allow_placeholder_prices is true.
insert into public.booking_addons (code, name, description, price, active, sort_order, vehicle_type, service_category,
  requires_ll, required_ll_vehicle_type, requires_same_state_ll, bundles_ll, price_is_placeholder)
values
  ('rto_2w_ll', '2W Learner''s Licence', 'Two-wheeler learner''s licence application handled by our team.', 800, false, 30, '2W', 'LEARNING_LICENSE', false, null, false, false, true),
  ('rto_4w_ll', '4W Learner''s Licence', 'Four-wheeler learner''s licence application handled by our team.', 1000, false, 31, '4W', 'LEARNING_LICENSE', false, null, false, false, true),
  ('rto_4w_dl', '4W Driving Licence (from Learner''s)', 'Four-wheeler driving licence for customers who already hold an eligible learner''s licence.', 2000, false, 32, '4W', 'DRIVING_LICENSE', true, '4W', true, false, true)
on conflict (code) do nothing;

-- What the customer asked for, so Sales and Operations can see exactly what was requested.
alter table public.booking
  add column if not exists service_requirement text,
  add column if not exists qualification jsonb,
  add column if not exists rto_lines jsonb;
alter table public.booking drop constraint if exists booking_service_requirement_check;
alter table public.booking add constraint booking_service_requirement_check
  check (service_requirement is null or service_requirement in ('CLASSES_ONLY', 'CLASSES_AND_RTO', 'RTO_ONLY'));

insert into public.app_settings (key, value)
values ('rto_rules', '{"home_state": "KA", "migration_for_other_state_ll": true, "allow_placeholder_prices": true}'::jsonb)
on conflict (key) do nothing;
