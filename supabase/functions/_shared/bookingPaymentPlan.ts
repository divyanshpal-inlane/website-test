import { BookingError } from "./errors.ts";

// deno-lint-ignore no-explicit-any
type Db = any;
type Plan = { installment_mode: string; installment1_amount: unknown; installment2_amount: unknown };

function savedPaymentPlan(booking: Plan, locked: boolean) {
  return {
    locked,
    installment: {
      mode: booking.installment_mode,
      installment1: booking.installment1_amount,
      installment2: booking.installment2_amount,
    },
  };
}

export function assertExpectedPaymentPlan(booking: Plan, expectedMode: unknown, locked: boolean) {
  if (expectedMode === undefined || expectedMode === booking.installment_mode) return;
  throw new BookingError(409, "payment_plan_changed", "Your payment choice has changed. Review the updated amount before paying.", savedPaymentPlan(booking, locked));
}

// Read only for the session whose soft hold became this booking; the public
// hold timer alone does not establish ownership of a payment plan.
export async function readHeldBookingPaymentPlan(db: Db, bookingId: string, sessionId: string) {
  const { data: hold, error: holdError } = await db.from("booking_slot_holds").select("id")
    .eq("converted_booking_id", bookingId).eq("client_session_id", sessionId).eq("status", "converted")
    .limit(1).maybeSingle();
  if (holdError) throw holdError;
  if (!hold) return null;

  const { data: booking, error } = await db.from("booking")
    .select("status, installment_mode, installment1_amount, installment2_amount, payment_plan_locked_at")
    .eq("id", bookingId).maybeSingle();
  if (error) throw error;
  if (!booking) return null;
  const { data: orders, error: orderError } = await db.from("booking_gateway_orders").select("status").eq("booking_id", bookingId);
  if (orderError) throw orderError;
  const orderList = Array.isArray(orders) ? orders : [];
  // An order that is only "ready" (checkout opened, nothing paid) can still be replaced, so it does not lock the plan.
  // The server re-checks Razorpay for any payment before it replaces the order.
  const hasBlockingOrder = orderList.some((order: { status?: string }) => order.status !== "ready");
  const hasReadyOrder = orderList.some((order: { status?: string }) => order.status === "ready");
  const lockedByTimestamp = Boolean(booking.payment_plan_locked_at) && !hasReadyOrder;
  return savedPaymentPlan(booking, booking.status !== "created" || lockedByTimestamp || hasBlockingOrder);
}

// This update takes the same booking row lock as change_held_booking_payment_plan.
// If the plan changed since the caller read it, don't start a payment with stale amounts.
export async function lockBookingPaymentPlan(db: Db, bookingId: string, mode: string) {
  const { data, error } = await db.from("booking")
    .update({ payment_plan_locked_at: new Date().toISOString() })
    .eq("id", bookingId).eq("status", "created").eq("installment_mode", mode)
    .select("id").maybeSingle();
  if (error) throw error;
  if (data) return;

  const current = await db.from("booking")
    .select("installment_mode, installment1_amount, installment2_amount, payment_plan_locked_at")
    .eq("id", bookingId).maybeSingle();
  if (current.error) throw current.error;
  if (current.data) assertExpectedPaymentPlan(current.data, mode, Boolean(current.data.payment_plan_locked_at));
  throw new BookingError(409, "booking_not_payable", "This booking is not awaiting payment.");
}
