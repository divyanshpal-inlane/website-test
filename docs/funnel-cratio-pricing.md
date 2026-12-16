# Cratio pricing for funnel leads

Cratio must show the price the customer was actually shown. The funnel records the server quote (course + licence services) on the `rto_services_changed` event, and the draft builder reads it as the lead’s offered total. A paid booking or down payment keeps its own saved amount, which is the payment authority. No price is typed into code or the CRM payload: both the course price and the licence fee come from the configured catalogue and the recorded quote.

| Cratio field | Source |
| --- | --- |
| Course Fee | the course price in the recorded selection (what the customer saw) |
| Expected Revenue / Price Offered | the saved payment total, else the recorded course + licence quote, else the course price |

## Rollout

1. Deploy the funnel functions that build or send drafts together with `track-event`: `track-event`, `lead-draft-sync`, `cratio-lead-send`, and the funnel hooks that refresh a draft (`confirm-booking`, `approve-booking-payment`, `request-callback`, `funnel-entry-capture`, `capture-lead`, `price-unlock-capture`, `priority-hold`). The taxonomy change only widens the allowed `rto_services_changed` properties; unknown keys stay dropped.
2. Release the matching Website frontend. Older events keep working: a quote event without the breakdown leaves the previous behaviour in place, so no historical lead is repriced.
3. Verify a new funnel lead with a licence service: Course Fee is the course price, and Expected Revenue / Price Offered include the licence fee. Confirm a paid booking and a paid down payment still show their saved total. Check a lead created before the price change keeps its original figures. Do not rewrite already-sent Cratio leads.

## Combined price and payment stage (update)

- **One price everywhere.** Course Fee, Expected Revenue and Price Offered all carry the same combined number: the saved payment total, else the recorded course + licence/RTO quote, else the course price. Itemised amounts stay in Additional Notes. Discount and Refund Amount are never sent: the Website has neither.
- **50% payments** keep the full total in every price field, send the first half as Amount Paid and the balance as `amountDue`, and use the Lead Stage `50% PAYMENT DONE` in every licence case. Full payment is CLOSED WON; deposits keep their DP stages. The Webapp treats 50% and 100% identically.
- **Cratio configuration, not code.** The CRM Lead Stage dropdown must contain the exact option `50% PAYMENT DONE`, and the webhook mapping must map `amountDue` to Amount Due. A missing option falls back to NEW; a missing mapping leaves Amount Due empty. The Lead Stage name is a constant in `cratioFunnelRest.ts`, so a renamed CRM option is a one-line change.
- **Rollout.** Redeploy the funnel functions that build or send drafts (`cratio-lead-send`, `lead-draft-sync`, `confirm-booking`, `approve-booking-payment`, `request-callback`, `funnel-entry-capture`, `capture-lead`, `price-unlock-capture`, `priority-hold`). Verify one new full payment and one new 50% payment from the intended environment in Cratio. Existing leads are not rewritten.
