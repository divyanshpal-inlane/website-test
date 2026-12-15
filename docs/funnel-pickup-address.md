# Website pickup address and instructor coverage

Customer-facing pickup text comes from the actual address selected on the map or resolved from the pin. It never falls back to an instructor’s coverage area, coordinates, or a generic GPS label. If no address is available, leave the pickup label blank. The instructor coverage area and the original coordinates still drive availability and scheduling.

## Rollout

1. Verify the Website review page using a selected pickup whose instructor coverage label is different. The location picker, **Your plan**, and **Your details** should all show the selected pickup; the eligible instructors should remain unchanged.
2. Release the Website frontend and the matching funnel-only `get-booking-slots` function. The function no longer fills in the scheduling area as the pickup label for requests with no available slots. No database migration or new environment variable is required.
3. Verify both a named pickup and a pickup with no usable address. Check that the saved booking or reservation carries the selected address when available, without altering the pin, availability, pricing, or payment mode. Do not rewrite existing bookings or resend CRM leads as part of this update.
