import { completeBookingGatewayPayment, type GatewayDeps } from "./bookingGateway.ts";
import { completeDpWebhookPayment } from "./dpHandler.ts";
import { verifyGatewaySignature } from "./razorpayValidation.ts";
import { BookingError } from "./errors.ts";
import { recordLatePaymentOnArchivedOrder } from "./bookingPlanSwitch.ts";

export async function handleBookingWebhook(rawBody: string, signature: string | null, db: any, deps: GatewayDeps) {
  const testSecret = deps.env("FUNNEL_RAZORPAY_TEST_WEBHOOK_SECRET");
  const testSignature = Boolean(testSecret) && await verifyGatewaySignature(rawBody, signature, testSecret);
  const sharedSignature = await verifyGatewaySignature(rawBody, signature, deps.env("RAZORPAY_WEBHOOK_SECRET"));
  if (!testSignature && !sharedSignature) {
    throw new BookingError(401, "invalid_webhook_signature", "Invalid webhook signature.");
  }
  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new BookingError(400, "invalid_webhook", "Invalid webhook payload.");
  }
  if (!["payment.captured", "order.paid"].includes(event.event)) return { received: true, ignored: true };
  const payment = event.payload?.payment?.entity;
  if (typeof payment?.id !== "string" || typeof payment?.order_id !== "string") {
    throw new BookingError(400, "invalid_webhook", "Missing payment details.");
  }

  const { data: row, error } = await db
    .from("booking_gateway_orders")
    .select("*")
    .eq("order_id", payment.order_id)
    .maybeSingle();
  if (error) throw error;

  if (row) {
    if (row.mode === "gateway_test" ? testSecret && !testSignature : !sharedSignature) {
      throw new BookingError(401, "invalid_webhook_signature", "Invalid webhook signature for this order mode.");
    }
    await completeBookingGatewayPayment(db, row, payment.id, deps);
    // Replay confirmation even on duplicate events: its existing Ops/CRM actions are idempotent.
    const { error: confirmError, data } = await db.functions.invoke("confirm-booking", {
      body: { bookingId: row.booking_id },
    });
    if (confirmError || data?.success === false) {
      throw new BookingError(503, "confirmation_pending", "Payment recorded; booking confirmation will be retried.");
    }
    // Best-effort idempotent onboarding email (deduped by booking.onboarding_email_sent_at).
    if (db.functions?.invoke) {
      try {
        await db.functions.invoke("send-booking-onboarding-email", { body: { bookingId: row.booking_id } });
      } catch (emailErr) {
        console.error(
          "bookingWebhook: onboarding email failed",
          emailErr instanceof Error ? emailErr.message : String(emailErr),
        );
      }
    }
    return { received: true };
  }

  // Fallback: check whether this order belongs to a DP shortage payment.
  const { data: dpRow, error: dpError } = await db
    .from("funnel_dp_payments")
    .select("*")
    .eq("order_id", payment.order_id)
    .maybeSingle();
  if (dpError) throw dpError;
  if (dpRow) {
    if (dpRow.mode === "gateway_test" ? testSecret && !testSignature : !sharedSignature) {
      throw new BookingError(401, "invalid_webhook_signature", "Invalid webhook signature for this order mode.");
    }
    await completeDpWebhookPayment(db, dpRow, payment.id, deps);
    return { received: true, kind: "dp" };
  }

  // A payment on an order replaced by a plan switch: keep the evidence for Ops (refund or reconcile).
  if (await recordLatePaymentOnArchivedOrder(db, payment.order_id, payment.id)) return { received: true, kind: "replaced_order" };

  // This account can also have payments from the existing hosted application.
  return { received: true, ignored: true };
}
