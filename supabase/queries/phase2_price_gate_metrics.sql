-- Phase 2 — price-gate funnel metrics (READ-ONLY).
--
-- The A/B split was removed, so there is no control/gated comparison here. This
-- is a single funnel for visitors who reached the price gate. When A/B is
-- reintroduced, add the variant dimension back.
--
-- Unit of analysis: a browsing SESSION (counting sessions, not events, keeps a
-- chatty visitor from skewing a rate).
--
-- LIMIT (until the new frontend is live for everyone): `course_list_viewed` is
-- also emitted by the old open-pricing site, so `catalogue_sessions` includes
-- visitors who never saw a gate. The unlock/capture/booking figures are not
-- affected, because only the gate emits `price_unlock_attempted` and the
-- capture below is filtered to `capture_source = 'course_price_unlock'`.
--
-- Adjust the window in `params`.

with params as (
  select timestamptz '2026-11-20T00:00:00+05:30' as from_ts,
         timestamptz '2026-12-31T23:59:59+05:30' as to_ts
),
ev as (
  select e.session_id, e.event_name, e.properties, e.occurred_at
  from public.lead_events e, params p
  where e.occurred_at between p.from_ts and p.to_ts
),
per_session as (
  select
    session_id,
    bool_or(event_name = 'course_list_viewed')                                   as saw_catalogue,
    bool_or(event_name = 'price_unlock_attempted')                               as attempted_unlock,
    bool_or(event_name = 'lead_sheet_dismissed')                                 as dismissed_sheet,
    bool_or(event_name = 'lead_captured'
            and properties->>'capture_source' = 'course_price_unlock')           as captured_via_gate,
    bool_or(event_name = 'booking_confirmed')                                    as booked
  from ev
  group by session_id
)
select
  count(*) filter (where saw_catalogue)                                          as catalogue_sessions,
  count(*) filter (where attempted_unlock)                                       as price_unlock_sessions,
  count(*) filter (where captured_via_gate)                                      as lead_capture_sessions,
  -- Dismissals and abandonment are counted ONLY inside sessions that attempted an
  -- unlock, so every rate below has a numerator that is a subset of its denominator.
  count(*) filter (where attempted_unlock and dismissed_sheet
                   and not captured_via_gate)                                    as dismissed_sessions,
  count(*) filter (where attempted_unlock and not captured_via_gate
                   and not dismissed_sheet)                                      as abandoned_in_sheet,
  -- Rates against their natural denominators.
  round(100.0 * count(*) filter (where captured_via_gate)
        / nullif(count(*) filter (where attempted_unlock), 0), 2)                as lead_capture_rate_pct,
  round(100.0 * count(*) filter (where attempted_unlock and dismissed_sheet
                                  and not captured_via_gate)
        / nullif(count(*) filter (where attempted_unlock), 0), 2)                as sheet_dismissal_rate_pct,
  -- Booking conversion (booking_confirmed is written server-side by confirm-booking).
  count(*) filter (where captured_via_gate and booked)                           as captured_and_booked_sessions,
  round(100.0 * count(*) filter (where captured_via_gate and booked)
        / nullif(count(*) filter (where captured_via_gate), 0), 2)               as capture_to_booking_pct
from per_session;

-- A capture is one lead_captured per lead by construction. A mismatch here means
-- the uniqueness guarantee is broken.
select count(*) as lead_captured_events,
       count(distinct lead_id) as distinct_leads
from public.lead_events
where event_name = 'lead_captured'
  and properties->>'capture_source' = 'course_price_unlock';

-- Gate captures per day (trend).
select date_trunc('day', e.occurred_at at time zone 'Asia/Kolkata')::date as day,
       count(*) as gate_captures
from public.lead_events e
where e.event_name = 'lead_captured'
  and e.properties->>'capture_source' = 'course_price_unlock'
group by 1
order by 1 desc;
