-- Base class price remains available for CRM/course breakdown. The quoted
-- total includes any separately chargeable licence services selected for DP.
ALTER TABLE public.funnel_instructor_shortages
  ADD COLUMN quoted_total numeric(10,2)
  CHECK (quoted_total IS NULL OR (course_price IS NOT NULL AND quoted_total >= course_price));

-- Keep the current materialization, legacy fallback and permissions intact.
-- Apply after the staged payment/reporting and DP referral-retry migrations.
-- An unfamiliar function body stops this migration rather than changing a
-- different billing rule. Existing receipts/enrollments are not repriced.
DO $migration$
DECLARE
  target record;
  definition text;
  replacement text;
  old_token constant text := 's.course_price';
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('public.materialize_partial_course_payment(uuid)', 6, 'coalesce(s.quoted_total,s.course_price)'),
    ('public.materialize_partial_course_payment_referral_retry(uuid)', 6, 'coalesce(s.quoted_total,s.course_price)'),
    ('public.payment_tracker_dp_rows(text)', 3, 'coalesce(s.quoted_total,s.course_price)'),
    ('public.learner_issue_customer_receipts()', 1, 'coalesce(s.quoted_total,s.course_price)')
  ) AS functions(signature, occurrences, new_token)
  LOOP
    SELECT pg_get_functiondef(target.signature::regprocedure) INTO STRICT definition;
    replacement := replace(definition, old_token, target.new_token);
    IF definition IS NULL OR
       (length(definition) - length(replace(definition, old_token, ''))) <> target.occurrences * length(old_token)
       OR position('s.quoted_total' IN definition) > 0 THEN
      RAISE EXCEPTION 'Unexpected DP pricing definition for %; review before applying', target.signature;
    END IF;
    EXECUTE replacement;
  END LOOP;
END $migration$;
