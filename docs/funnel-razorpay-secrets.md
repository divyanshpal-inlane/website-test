# Funnel Razorpay configuration reference

Set values in Supabase Edge Function Secrets, not source code, GitHub Pages variables, or the browser `.env`. This document intentionally contains no credentials.

| Function secret | Purpose |
|---|---|
| `FUNNEL_RAZORPAY_TEST_KEY_ID` | Scoped Razorpay Test Mode API key ID (`rzp_test_…`) for website course and deposit orders |
| `FUNNEL_RAZORPAY_TEST_KEY_SECRET` | Matching scoped Razorpay Test Mode API key secret |
| `FUNNEL_RAZORPAY_TEST_WEBHOOK_SECRET` | Signing secret matching the Razorpay Test Mode booking webhook registration |

The booking webhook path is `/functions/v1/booking-razorpay-webhook` on the Supabase project that owns the funnel. Do not replace the standalone Webapp's `razorpay-webhook` or its shared credentials. Verify the exact key ID from Razorpay, including letters versus digits. API and webhook secrets are different; never reuse one as the other. Rotate any credential pasted into chat before putting it into regular use.
