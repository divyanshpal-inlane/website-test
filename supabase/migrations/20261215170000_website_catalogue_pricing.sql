-- Website price sheet only. Keep shared Courses / booking_addons, durations,
-- historical booking snapshots and captured payments unchanged.
DO $migration$
DECLARE
  item record;
  matches uuid[];
  booked_hours integer;
  prices jsonb := '{}'::jsonb;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      (ARRAY['comprehensive/beginner''s course','comprehensive/beginner course','beginner course'], 7000, 10),
      (ARRAY['demo class','demo lesson'], 1000, 1),
      (ARRAY['parking'], 1500, 2),
      (ARRAY['flyover'], 1500, 2),
      (ARRAY['slopes'], 1500, 2),
      (ARRAY['traffic'], 3000, 4),
      (ARRAY['parking + flyover'], 3000, 4),
      (ARRAY['slopes + parking'], 3000, 4),
      (ARRAY['traffic + flyover'], 4500, 6),
      (ARRAY['traffic + parking'], 4500, 6),
      (ARRAY['traffic + flyover + parking'], 6000, 8)
    ) AS sheet(names, price, hours)
  LOOP
    SELECT array_agg(id), min(coalesce(nullif(duration,0),total_lessons))
      INTO matches, booked_hours
    FROM public."Courses"
    WHERE enabled IS DISTINCT FROM false AND regexp_replace(
      regexp_replace(lower(btrim(name)), '^mini course\s*-\s*', ''), '\s*\+\s*', ' + ', 'g'
    ) = ANY(item.names);
    IF coalesce(cardinality(matches),0) <> 1 OR booked_hours IS DISTINCT FROM item.hours THEN
      RAISE EXCEPTION 'Website price sheet course % did not resolve to one enabled % hour course', item.names[1], item.hours;
    END IF;
    prices := prices || jsonb_build_object(matches[1]::text, item.price);
  END LOOP;

  IF (SELECT count(*) FROM public.booking_addons WHERE code IN ('rto_4w_ll','rto_4w_ll_dl')) <> 2 THEN
    RAISE EXCEPTION 'Website price sheet requires the 4W LL and 4W LL+DL catalogue entries';
  END IF;

  INSERT INTO public.app_settings(key, value, description)
  VALUES ('website_catalogue_pricing', jsonb_build_object(
    'courses', prices,
    'addons', jsonb_build_object('rto_4w_ll_dl', 4000, 'rto_4w_ll', 1500),
    'enabled_addons', jsonb_build_array('rto_4w_ll')
  ), 'Website funnel price overrides keyed by course ID and add-on code. Not used by standalone Sales or Webapp checkout.')
  ON CONFLICT (key) DO NOTHING;
END $migration$;
