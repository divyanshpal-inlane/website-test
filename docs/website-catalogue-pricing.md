# Website funnel price sheet

The prices below apply only to new Website funnel quotes on origins listed in `FUNNEL_WEBSITE_PRICING_PILOT_ORIGINS`, not Sales or standalone Webapp checkout. An empty allowlist leaves existing catalogue pricing in effect. The price sheet is stored in `app_settings.website_catalogue_pricing`, keyed by course ID and add-on code. The Website catalogue, RTO quote, checkout, and reservation quote read the same server-side setting. Purchases already saved keep their original quote and payments.

| Website course | Price | Hours |
| --- | ---: | ---: |
| Beginner Course | ₹7,000 | 10 |
| Demo Lesson | ₹1,000 | 1 |
| Parking, Flyover, Slopes (each) | ₹1,500 | 2 |
| Traffic | ₹3,000 | 4 |
| Parking + Flyover, Slopes + Parking (each) | ₹3,000 | 4 |
| Traffic + Flyover, Traffic + Parking (each) | ₹4,500 | 6 |
| Traffic + Flyover + Parking | ₹6,000 | 8 |
| 4W LL + DL | ₹4,000 | — |
| 4W LL only | ₹1,500 | — |

The testing catalogue also enables the priced 4W LL offer through `enabled_addons` without enabling it in the shared catalogue. The licence-first DP policy is separate from catalogue pricing. At a deposit-eligible pickup, both licence options use the same configured deposit. For example, with a ₹2,500 deposit, a Beginner course with LL + DL costs ₹11,000 and leaves ₹8,500 due; with LL only it costs ₹8,500 and leaves ₹6,000 due. Switching the licence option before starting payment changes the total and balance, not the deposit.

## Rollout checks

1. Verify the configured price sheet and course hours by read-back before rollout. If the setting is absent, dry-run and apply only `20261215170000_website_catalogue_pricing.sql`. The migration aborts on missing, duplicate, disabled, or wrong-duration course matches. Do not change shared course records to bypass it or replay an already applied migration.
2. Configure the pilot origins before deploying the Website functions; do not allowlist the public Website for a test-only rollout. Ensure `20261215150000_funnel_dp_quote_total.sql` and `20261215160000_funnel_licence_first_deposit.sql` are installed before rolling out the related functions. Coordinate `get-booking-config`, `rto-quote`, `get-booking-slots`, `create-booking`, `priority-hold`, and the funnel-only consumers of the shared DP/lead-draft modules.
3. Verify new full, 50/50 and reservation quotes agree with the order, receipt and Payment Tracker in Test Mode; confirm a previously saved order and a standalone Webapp course retain their original prices. Do not rerun or resend existing customer payments or leads.
4. After the compatible public Website build is live and approved, add its exact HTTPS origin to `FUNNEL_WEBSITE_PRICING_PILOT_ORIGINS`. Read back the catalogue and quote from that origin. Removing the origin rolls back pricing for new quotes only. OTP, the ₹2,500 test deposit, and Razorpay mode have separate controls; a price rollout must not change them.
