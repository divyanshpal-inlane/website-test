# Website funnel contact verification

The website booking entry sheet collects name and mobile number and verifies that number by WhatsApp via Heltar. Regular checkout requires a valid email address for booking communications, but does not send or require an email code. The server still requires phone verification for sign-up, callbacks and new regular bookings when the feature is enabled. The reservation deposit flow does not collect email. This is contact verification, not a replacement for Lane app authentication or its existing OTP systems.

## Server configuration (secret names only)

- `FUNNEL_OTP_HMAC_SECRET`: new random server-only value, at least 32 characters. Never use a `VITE_` variable for it.
- `HELTAR_API_KEY`: existing server credential. Configure `FUNNEL_HELTAR_OTP_TEMPLATE` and `FUNNEL_HELTAR_OTP_TEMPLATE_CONTENT` to the approved verification template with exactly one body variable for the six-digit code. The approved pilot template is `lane_seller_verification_otp` (`en`), with `FUNNEL_HELTAR_OTP_COPY_CODE=true` for its Copy code button and `FUNNEL_PHONE_OTP_TTL_SECONDS=600` to match its 10-minute expiry. Do not use the password-reset template for booking verification.
- `FUNNEL_CONTACT_OTP_PILOT_ORIGINS`: optional comma-separated preview origins. This temporarily exposes the real OTP flow on selected website origins without making older public frontend builds require verification. It is a rollout setting, not authentication. The backend still requires a real mobile code. Set the global booking flag once all public frontend builds support the flow.
- `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`: existing server-side mail credentials. `SMTP_HOST` defaults to `smtp.gmail.com`; `SMTP_PORT` defaults to `465`. The legacy email challenge sender requires TLS; Website checkout no longer calls it. `VITE_SMTP_FROM` alone cannot authenticate to SMTP.

## Enable deliberately

1. Dry-run and apply the two additive migrations `20261215120000_funnel_contact_otp.sql` and `20261215120100_funnel_contact_otp_template_ttl.sql`. They add isolated tables, restricted RPCs, and a small cleanup job. No existing authentication tables or hosted app Edge Functions change.
2. Configure the approved Heltar template and server-side secrets. Publish the Website build and its funnel functions `funnel-contact-otp`, `funnel-entry-capture`, `get-booking-config`, `create-booking`, and `request-callback` together. No OTP bytes or credentials are exposed in `get-booking-config`.
3. Set `app_settings.booking_flow.contact_otp_enabled` to `true` only after the UI and server are in place. Leaving it unset or false preserves the existing entry experience. Use approved test contacts for actual WhatsApp smoke tests before enabling for customers.

Codes default to five minutes unless the channel’s approved template uses a configured lifetime. A 60-second resend cooldown, five guesses per code, and backend send limits per contact and IP apply. Successful verification is bound to the exact session and contact for 12 hours; changing details does not carry verification forward. A verified code is removed from storage. The new sender doesn't log phone numbers, email addresses, OTPs or provider responses. The browser displays delivery failures and does not bypass verification.
