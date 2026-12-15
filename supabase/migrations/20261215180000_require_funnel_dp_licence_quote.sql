-- Defense in depth for new licence-first DP orders. Existing orders and
-- captures may still settle; do not rewrite or reprice them here.
CREATE FUNCTION public.require_funnel_dp_licence_quote()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE reservation public.funnel_instructor_shortages%ROWTYPE;
BEGIN
  SELECT * INTO STRICT reservation FROM public.funnel_instructor_shortages
    WHERE id = NEW.shortage_id FOR SHARE;
  IF reservation.service = 'CLASSES_AND_RTO'
    AND upper(coalesce(reservation.licence_type, '')) NOT IN ('LL', 'DL')
    AND coalesce(reservation.licence->>'hasFourWheelerDl', 'false') <> 'true'
    AND (reservation.quoted_total IS NULL OR reservation.quoted_total <= 0
      OR coalesce(reservation.licence->>'serviceCode', '') NOT IN ('rto_4w_ll', 'rto_4w_ll_dl')
      OR NEW.amount > reservation.quoted_total) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A complete course and licence quote is required for a new funnel deposit';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.require_funnel_dp_licence_quote() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER require_funnel_dp_licence_quote
BEFORE INSERT ON public.funnel_dp_payments
FOR EACH ROW WHEN (NEW.status IN ('creating', 'created'))
EXECUTE FUNCTION public.require_funnel_dp_licence_quote();
