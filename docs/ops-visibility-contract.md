# Ops visibility contract for Website lessons

A Website booking must look the same on every Ops screen at every stage. This keeps Sales from double-booking an instructor and Ops from seeing a customer who is still paying as a confirmed class.

| Stage | Schedule status | Sales Dashboard / Instructor Management shows |
| --- | --- | --- |
| "Hold my lessons" clicked, customer paying | `pending_payment` | Website tentative hold (light yellow) |
| Paid, waiting for Ops approval | `tentative` | Tentative, with learner and course (orange) |
| Approved | `booked` (then the normal class life) | Booked |
| Rejected, released, expired | `cancelled` / `rejected` | Nothing; the slot is free |

Why an overlay is needed: Website lessons are written to Supabase `Schedule` only. The Supabase to RDS sync skips hold-like rows, and Ops screens read RDS when `use_go_instructor` is on, so `pending_payment` (shown there as a purple booked block) and `tentative` (invisible) would be wrong. The staff-only function `get_active_website_slot_holds` returns these rows and the Webapp draws them (`src/lib/websiteLessonDisplay.ts`).

Rules for any change:
1. A new or renamed Schedule status for Website bookings goes into `supabase/functions/_shared/websiteLessonStates.ts`, `get_active_website_slot_holds`, and the Webapp display helper in the same release.
2. `scripts/prod-readiness-check.mjs` fails if production has a Website lesson in a status that is not in the contract, or if the overlay function no longer mentions every overlay state.
3. Do not read these screens' data as proof of a free slot: use the overlay or the funnel's own availability check.
