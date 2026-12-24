# Production readiness checks

Several funnel features are switched per origin (secrets holding allowed origins) or by database settings, so a feature can work on the testing site and be silently off on the production domain. Run both checks before every release and after changing any origin list or setting.

```
SUPABASE_URL=https://<ref>.supabase.co FUNNEL_ORIGINS=https://<site>,https://www.<site> \
SUPABASE_ACCESS_TOKEN=<token> node scripts/prod-readiness-check.mjs
SUPABASE_URL=... SUPABASE_ACCESS_TOKEN=... GIT_REF=origin/main node scripts/check-function-drift.mjs
```

`prod-readiness-check.mjs` is read-only: for every origin it checks live payments, phone OTP, the Website price sheet, instalments, the reservation deposit, that the live bundle is the funnel build and points at this project, that every funnel function answers, that the webhook rejects unsigned calls, and (with a token) that required secrets exist and settings are live. Expected values are in `scripts/prod-readiness.expected.json`; update that file when prices change.

A new production domain must be added to `FUNNEL_CONTACT_OTP_PILOT_ORIGINS` and `FUNNEL_WEBSITE_PRICING_PILOT_ORIGINS` (comma separated, exact origin, no path) before launch. Supabase never shows a secret's value, so keep the current list in your team notes before replacing it.

`check-function-drift.mjs` lists functions deployed before the newest commit in their own code or shared imports. Pushing to GitHub does not deploy; redeploy flagged functions together and re-run both checks.

The check also enforces docs/ops-visibility-contract.md: production Website lessons must be in a known status and the Ops overlay function must handle every Supabase-only state (pending_payment, tentative), so a new lesson state cannot reach production invisible to Ops.
