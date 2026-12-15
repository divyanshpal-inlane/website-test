# Website bookings: review history and pickup freshness

These are Website backend changes consumed by the Operations Webapp. Publishing the Git branches or building a Website testing link does not apply SQL or deploy an Edge Function.

## Later rollout

1. Reconcile the shared migration ledger and confirm the existing review-decision table, the captured DP receipt table, and the enrollment review/resubmission columns exist. `20261215130000_funnel_review_enrollment_history.sql` adds DP review history and a service-only latest-decision view. It backfills only decisions still recorded on captured-DP enrollments; it cannot recreate already cleared rejection markers.
2. Dry-run the two targeted migrations before applying them; do not replay the migration directory. `20261215140000_cratio_pickup_ignore_stale_updates.sql` depends on `20261214130000_cratio_pickup.sql` and replaces only `save_funnel_crm_pickup`. It does not rewrite pickup rows.
3. Coordinate the new `review-booking` Edge Function with the Operations Webapp history UI. The old Webapp history screen cannot paginate the new response. Deploy the schema first, then the Edge Function and compatible Webapp. Keep OTP rollout, payment switches, and Cratio destinations unchanged unless separately approved.
4. With an approved test account, verify that a rejected request disappears from pending, returns after a resubmission, and shows one approved summary plus both events in its timeline. Repeat for a captured down-payment request. Check that an unauthorized user cannot fetch history. Confirm that a stale pickup completion leaves the newer selection intact.

The existing admin authorization and server environment provide identity and credentials; no test users, project-specific URLs, provider secrets, or production toggles are required in this patch. History logging reports `historyRecorded: false` if a decision is applied but the log write fails; investigate that result rather than repeating the decision.
