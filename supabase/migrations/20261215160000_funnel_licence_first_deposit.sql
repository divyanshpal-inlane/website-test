-- Add only the licence-first deposit setting. Keep the existing LL/DL amount,
-- rollout flags, and all existing payment records unchanged.
UPDATE public.app_settings
SET value = value || jsonb_build_object('no_licence_amount', 2500)
WHERE key = 'priority_hold' AND jsonb_typeof(value) = 'object'
  AND NOT (value ? 'no_licence_amount');

-- A recovery/webhook can settle an older order during a price change. Keep
-- paid views and CRM on the captured receipt amount, not the latest offer.
DO $migration$
DECLARE
  definition text;
  anchor constant text := E'  set payment_status = ''paid'',\n      status = ''paid'',';
BEGIN
  SELECT pg_get_functiondef('public.complete_dp_gateway_payment(uuid,uuid,text,text,text,jsonb,timestamptz,text)'::regprocedure)
    INTO STRICT definition;
  definition := replace(definition, E'\r\n', E'\n');
  IF (length(definition) - length(replace(definition, anchor, ''))) <> length(anchor)
    OR position('p public.funnel_dp_payments%rowtype' IN definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected DP settlement definition; review before changing the paid snapshot';
  END IF;
  EXECUTE replace(definition, anchor, anchor || E'\n      dp_amount = p.amount,');
END $migration$;
