-- WhatsApp switch for messages the website funnel sends (through the hosted send-message function / Heltar).
-- funnel_whatsapp: true (default) = send as today; false = the funnel sends no WhatsApp. Only an explicit false turns it off.
-- funnel_whatsapp_disabled_types: message types to stop individually while the switch is on.
-- Does NOT affect the webapp, the learner app, the LL/DL reminders or messages to customers who did not come through the funnel.
insert into public.app_settings (key, value)
values ('messaging_flags', '{"funnel_whatsapp": true, "funnel_whatsapp_disabled_types": []}'::jsonb)
on conflict (key) do nothing;
