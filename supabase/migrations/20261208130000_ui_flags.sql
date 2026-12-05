-- Display switches Operations can change without a deploy. show_instructor_names: true (default, testing phase) / false.
-- The edge functions drop instructor names from every customer-facing response when it is false.
insert into public.app_settings (key, value)
values ('ui_flags', '{"show_instructor_names": true}'::jsonb)
on conflict (key) do nothing;
