# Soft callbacks: "Talk to an expert" and "Times don't work? We'll call you"

These two requests do not end the journey. The customer sees a confirmation popup ("You'll get a call shortly") and keeps exploring and booking. The callback lead is created at once with Lead Stage `CALL BACK`. If the customer later buys, the same lead is updated: a full payment becomes `CLOSED WON`, a first-50% payment `50% PAYMENT DONE`, and a deposit `DP Paid - Classes` or `DP Paid - LL/DL`, with the combined price and the notes rebuilt.

Only the licence callbacks still end the journey, show the thank-you page and block booking and payment for the phone: "no 4W licence + a 2W licence from another state" (`2w_other_state`) and "no 4W + no 2W" (`no_4w_no_2w`). The lock is decided by reason (`LOCKING_CALLBACK_REASONS` in `callbackLock.ts`), not by a stored flag, so older soft-callback rows no longer block.

## Updating a lead that was already sent

`app_settings.cratio_lead_sync.send.webhook_updates_existing` (default `false`) controls what happens when a customer already sent as a callback later pays.

- `false`: the webhook only creates, so a second post could duplicate the lead. The update is held until the REST API is configured.
- `true`: the same Mobile Number is posted again. Cratio updates the existing lead, but at the time of writing it fills **empty fields only** and does not overwrite Lead Stage, Additional Notes, Next Follow-up Notes, Drop Off Stage or Customer Path. See `Cratio_Webhook_Update_Issue.md` in the project context folder. Full updates need either an overwrite-on-duplicate option in Cratio or REST API credentials (`CRATIO_REST_BASE_URL`, `CRATIO_REST_API_KEY`).

## Rollout

1. Redeploy together every function that imports the lock or the draft code: `request-callback`, `create-booking`, `booking-razorpay-order`, `booking-razorpay-verify`, `get-booking-config`, `approve-booking-payment`, `priority-hold`, `funnel-entry-capture`, `price-unlock-capture`, and the Cratio functions (`cratio-lead-send`, `lead-draft-sync`, `confirm-booking`, `capture-lead`). A function left on the old build keeps rejecting payment after a callback.
2. Release the Website frontend with the popup. An older frontend still navigates to the thank-you page, but the backend no longer blocks it.
3. Set `webhook_updates_existing` only after the Cratio behaviour above is agreed. Verify with an approved test number: request a callback, pay in Test Mode, then read the lead back in Cratio (stage, price, notes). Do not resend existing leads.
