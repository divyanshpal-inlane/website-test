import { requestGateway, type GatewayDeps } from "./bookingGateway.ts";
import { funnelRazorpayEnv } from "./funnelRazorpayEnv.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * A customer who closed Razorpay without paying may switch between full and half payment. The saved Razorpay order has a fixed
 * amount, so the unpaid order is moved to the archive (the next payment creates a fresh one for the new amount).
 * Safety: Razorpay is asked first. Any captured or authorized payment on the old order keeps the plan locked.
 * Returns { released } and never throws for "stay locked" outcomes: the caller's plan change then answers locked.
 */
export async function releaseUnpaidOrderForPlanChange(
  db: Db,
  bookingId: string,
  requestedMode: string,
  deps: Pick<GatewayDeps, "env" | "fetchFn">,
): Promise<{ released: boolean; reason?: string }> {
  const { data: booking, error } = await db.from("booking").select("installment_mode, status").eq("id", bookingId).maybeSingle();
  if (error) throw error;
  if (!booking || booking.status !== "created" || booking.installment_mode === requestedMode) return { released: false, reason: "no_change" };

  const { data: row, error: rowError } = await db.from("booking_gateway_orders").select("*").eq("booking_id", bookingId).maybeSingle();
  if (rowError) throw rowError;
  if (!row) return { released: false, reason: "no_order" };
  if (row.status !== "ready" || !row.order_id) return { released: false, reason: `order_${row.status}` };

  const gateway = { ...deps, env: funnelRazorpayEnv(deps.env, row.mode) } as GatewayDeps;
  // A gateway failure throws 502: the customer keeps the saved plan rather than risk a double charge.
  const result = await requestGateway(gateway, `orders/${encodeURIComponent(row.order_id)}/payments`);
  const payments = Array.isArray(result?.items) ? result.items : [];
  if (payments.some((p: { status?: string }) => p.status === "captured" || p.status === "authorized")) {
    return { released: false, reason: "payment_received" };
  }
  const { data, error: releaseError } = await db.rpc("release_unpaid_booking_gateway_order", { p_booking_id: bookingId });
  if (releaseError) throw releaseError;
  if (data?.released !== true) return { released: false, reason: data?.reason ?? "not_released" };
  return { released: true };
}

/** A payment arrived on an order that was replaced by a plan switch: record it so Ops can refund or reconcile it. */
export async function recordLatePaymentOnArchivedOrder(db: Db, orderId: string, paymentId: string): Promise<boolean> {
  const { data, error } = await db.from("booking_gateway_order_archive").select("id, late_payment_id").eq("order_id", orderId).maybeSingle();
  if (error) throw error;
  if (!data) return false;
  if (!data.late_payment_id) {
    const { error: updateError } = await db.from("booking_gateway_order_archive")
      .update({ late_payment_id: paymentId, late_captured_at: new Date().toISOString() }).eq("id", data.id);
    if (updateError) throw updateError;
  }
  console.error("bookingWebhook: LATE PAYMENT on a replaced order, needs refund or reconciliation", orderId, paymentId);
  return true;
}

