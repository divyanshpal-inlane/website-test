# Website funnel price sheet

The prices below apply only to new Website funnel quotes, not Sales or standalone Webapp checkout. The price sheet is stored in `app_settings.website_catalogue_pricing`, keyed by course ID and add-on code. The Website catalogue, RTO quote, checkout, and reservation quote read the same server-side setting. Purchases already saved keep their original quote and payments.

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

The existing ₹2,500 licence-first DP policy is separate from catalogue pricing. For example: a Beginner course with LL + DL costs ₹11,000; a ₹2,500 reservation leaves ₹8,500 due. An LL-only Beginner booking costs ₹8,500; if a DP is offered under the existing coverage rules, ₹6,000 remains. Eligibility, course hours, and the deposit itself are unchanged by this price sheet.

## Rollout checks

1. Confirm the live catalogue row matches and hours with a read-only check. Dry-run only `20261215170000_website_catalogue_pricing.sql`. The migration aborts on missing, duplicate, disabled, or wrong-duration course matches. Do not change shared course records to bypass it.
2. Ensure `20261215150000_funnel_dp_quote_total.sql` and `20261215160000_funnel_licence_first_deposit.sql` are installed before rolling out the related functions. Keep gateway mode and payment settings unchanged. Coordinate `get-booking-config`, `rto-quote`, `get-booking-slots`, `create-booking`, `priority-hold`, and the funnel-only consumers of the shared DP/lead-draft modules.
3. Verify new full, 50/50 and reservation quotes agree with the order, receipt and Payment Tracker in Test Mode; confirm a previously saved order and a standalone Webapp course retain their original prices. Do not rerun or resend existing customer payments or leads.
