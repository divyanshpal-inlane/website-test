-- The hold-extension migration replaced confirm_booking_slots with a version
-- that evaluates v_lesson_index only once when opening the cursor. Restore
-- Lesson 1..N assignment without changing hold expiry, locking, or payment.
-- Only patch the verified hold-extension body. An unexpected live definition
-- must be reviewed rather than overwritten; CREATE OR REPLACE keeps the ACL.
DO $migration$
DECLARE
  target regprocedure := 'public.confirm_booking_slots(uuid,uuid)'::regprocedure;
  body text;
  ddl text;
  patched_body text;
  old_cursor constant text := $old$    select s.id,
           coalesce((
             select l.id from public."Lesson" l
             where l.course_id = v_course_id and l.number = v_lesson_index
             limit 1
           ), null) as lesson_id
    from public."Schedule" s
    where s.booking_id = p_booking_id
      and s.status = 'pending_payment'
    order by s.id$old$;
  new_cursor constant text := $new$    with numbered as (
      select s.id,
             row_number() over (order by s.date, s.start_time, s.id) as lesson_number
      from public."Schedule" s
      where s.booking_id = p_booking_id
        and s.status = 'pending_payment'
    )
    select n.id,
           (select l.id from public."Lesson" l
            where l.course_id = v_course_id and l.number = n.lesson_number
            order by l.id limit 1) as lesson_id
    from numbered n
    order by n.id$new$;
BEGIN
  SELECT replace(prosrc, E'\r\n', E'\n'),
         replace(pg_get_functiondef(oid), E'\r\n', E'\n')
  INTO STRICT body, ddl
  FROM pg_proc WHERE oid = target;

  -- A Windows Git checkout can also add CRLF to the cursor literals.
  patched_body := replace(body, replace(old_cursor, E'\r\n', E'\n'), replace(new_cursor, E'\r\n', E'\n'));
  patched_body := replace(patched_body, E'  v_lesson_id uuid;\n  v_lesson_index int := 1;\n', '');
  patched_body := replace(patched_body, E'    v_lesson_index := v_lesson_index + 1;\n', '');

  -- Also allow a rerun of this exact patch, but not a different implementation.
  IF md5(body) = '0fbb91593e3795a0bc656a61e9e61032' THEN
    RETURN;
  END IF;

  IF md5(body) <> '14ca38206a65abf019231bef922e613f'
      OR md5(patched_body) <> '0fbb91593e3795a0bc656a61e9e61032' THEN
    RAISE EXCEPTION 'Unexpected confirm_booking_slots body; review before applying lesson-order fix';
  END IF;

  EXECUTE replace(ddl, body, patched_body);
END;
$migration$;
