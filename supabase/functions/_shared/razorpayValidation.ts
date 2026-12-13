import { BookingError } from "./errors.ts";

export function bookingCharge(booking: { total_amount: unknown; installment_mode: unknown; installment1_amount: unknown; installment2_amount: unknown }) {
  const total = Number(booking.total_amount);
  const first = Number(booking.installment1_amount);
  const second = Number(booking.installment2_amount);
  if (!Number.isFinite(total) || total <= 0 || !["full", "first_half"].includes(String(booking.installment_mode))) {
    throw new BookingError(422, "invalid_booking_price", "Booking price is not configured.");
  }
  if (booking.installment_mode === "first_half" && (!Number.isFinite(first) || !Number.isFinite(second) || first <= 0 || second <= 0 || Math.round((first + second) * 100) !== Math.round(total * 100))) {
    throw new BookingError(422, "invalid_booking_price", "Booking installments do not match the total.");
  }
  return booking.installment_mode === "first_half" ? first : total;
}

export function assertGatewayKey(mode: string, key: string) {
  const prefix = mode === "gateway_test" ? "rzp_test_" : mode === "live" ? "rzp_live_" : null;
  if (!prefix || !key.startsWith(prefix)) {
    throw new BookingError(503, "payment_not_configured", "Payment credentials do not match the configured gateway mode.");
  }
}

export async function verifyGatewaySignature(payload: string, signature: unknown, secret: string) {
  if (!secret || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(signature.match(/../g)!, (v) => parseInt(v, 16));
  return await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(payload));
}

/** Only a captured payment for this exact order, amount and currency may fulfill a booking. */
export async function verifyCapturedPayment({ orderId, paymentId, amount, keyId, secret, fetchFn = fetch }: {
  orderId: string; paymentId: string; amount: number; keyId: string; secret: string; fetchFn?: typeof fetch;
}) {
  const headers = { Authorization: `Basic ${btoa(`${keyId}:${secret}`)}` };
  let order: any, payment: any;
  try {
    const responses = await Promise.all([
      fetchFn(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, { headers, signal: AbortSignal.timeout(10000) }),
      fetchFn(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, { headers, signal: AbortSignal.timeout(10000) }),
    ]);
    if (responses.some((r) => !r.ok)) throw new Error("Gateway lookup failed");
    [order, payment] = await Promise.all(responses.map((r) => r.json()));
  } catch {
    throw new BookingError(502, "payment_verification_unavailable", "Unable to confirm payment yet. Please retry; do not pay again.");
  }
  const paise = Math.round(amount * 100);
  if (paise <= 0 || order.id !== orderId || payment.id !== paymentId || payment.order_id !== orderId ||
      order.amount !== paise || payment.amount !== paise || order.currency !== "INR" || payment.currency !== "INR" ||
      order.status !== "paid" || payment.status !== "captured") {
    throw new BookingError(409, "payment_verification_failed", "Payment is not captured for the expected order and amount.");
  }
  return payment;
}
