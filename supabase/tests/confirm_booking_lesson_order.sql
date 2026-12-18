-- Run with psql -X -v ON_ERROR_STOP=1 -f <this file> on an empty disposable DB.
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.app_settings (key text PRIMARY KEY, value jsonb);
INSERT INTO public.app_settings VALUES ('booking_flow', '{"hold_minutes":15}');
CREATE TABLE public.booking (id uuid PRIMARY KEY, learner_id uuid, course_id uuid, status text, created_at timestamptz);
CREATE TABLE public."Lesson" (id uuid PRIMARY KEY, course_id uuid, number int);
CREATE TABLE public."Schedule" (
  id bigint PRIMARY KEY, booking_id uuid, instructor_id uuid, date date,
  start_time time, end_time time, status text, "isTentative" boolean,
  enabled boolean, payment_id uuid, lesson_id uuid, otp text
);

\ir ../migrations/20261209160000_booking_hold_extension.sql
REVOKE ALL ON FUNCTION public.confirm_booking_slots(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_booking_slots(uuid, uuid) TO service_role;

INSERT INTO public."Lesson" VALUES
  ('00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 1),
  ('00000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001', 2),
  ('00000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001', 3);
INSERT INTO public.booking (id, learner_id, course_id, status, created_at, hold_started_at) VALUES
  ('20000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'payment_completed', now() - interval '25 minutes', now() - interval '1 minute'),
  ('20000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001', 'payment_completed', now() - interval '25 minutes', NULL);
-- Insert out of chronological ID order, including consecutive same-day slots.
INSERT INTO public."Schedule" (id, booking_id, instructor_id, date, start_time, end_time, status) VALUES
  (1, '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', current_date + 2, '09:00', '10:00', 'pending_payment'),
  (2, '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', current_date + 1, '10:00', '11:00', 'pending_payment'),
  (3, '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', current_date + 1, '09:00', '10:00', 'pending_payment'),
  (4, '20000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000001', current_date + 3, '09:00', '10:00', 'pending_payment');

\ir ../migrations/20261218120000_restore_confirm_booking_lesson_order.sql
\ir ../migrations/20261218120000_restore_confirm_booking_lesson_order.sql

DO $test$
DECLARE
  live_booking constant uuid := '20000000-0000-0000-0000-000000000001';
  expired_booking constant uuid := '20000000-0000-0000-0000-000000000002';
  payment constant uuid := '50000000-0000-0000-0000-000000000001';
  result jsonb;
  lesson_numbers int[];
BEGIN
  result := public.confirm_booking_slots(live_booking, payment);
  IF result->>'scheduling_mode' IS DISTINCT FROM 'direct' OR (result->>'scheduled')::int IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Extended hold should confirm all slots: %', result;
  END IF;
  SELECT array_agg(l.number ORDER BY s.id) INTO lesson_numbers
  FROM public."Schedule" s JOIN public."Lesson" l ON l.id = s.lesson_id
  WHERE s.booking_id = live_booking AND s.status = 'tentative'
    AND s."isTentative" AND NOT s.enabled AND s.payment_id = payment;
  IF lesson_numbers IS DISTINCT FROM ARRAY[3,2,1] THEN
    RAISE EXCEPTION 'Expected one lesson per slot in chronological order, got %', lesson_numbers;
  END IF;
  IF (public.confirm_booking_slots(live_booking, payment)->>'scheduling_mode') IS DISTINCT FROM 'already_confirmed' THEN
    RAISE EXCEPTION 'Booking confirmation must remain idempotent';
  END IF;
  result := public.confirm_booking_slots(expired_booking, payment);
  IF result->>'error' IS DISTINCT FROM 'hold_expired'
      OR NOT EXISTS (SELECT 1 FROM public."Schedule" WHERE id = 4 AND status = 'cancelled' AND lesson_id IS NULL) THEN
    RAISE EXCEPTION 'An expired hold must still release its slot: %', result;
  END IF;
  IF has_function_privilege('anon', 'public.confirm_booking_slots(uuid,uuid)', 'EXECUTE')
      OR NOT has_function_privilege('service_role', 'public.confirm_booking_slots(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'The patch must preserve execution privileges';
  END IF;
END;
$test$;
ROLLBACK;
