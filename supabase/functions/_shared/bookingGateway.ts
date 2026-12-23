import { BookingError } from "./errors.ts";
import { assertExpectedPaymentPlan, lockBookingPaymentPlan } from "./bookingPaymentPlan.ts";
import { assertLearnerHasNoCallbackLock } from "./callbackLock.ts";
import { assertGatewayKey, bookingCharge, verifyCapturedPayment, verifyGatewaySignature } from "./razorpayValidation.ts";
import { llServicesFor, purchasedRtoCodes } from "./llServices.ts";
import { pipelineOpenedNote, THANK_YOU_MESSAGE_TYPE } from "./webRecords.ts";
import { deriveHashedClientEventId, emitServerEvent } from "./funnelEvents.ts";
import { findLeadByPhone } from "./funnelStore.ts";
import { phoneToLast10 } from "./funnelTaxonomy.ts";

type Db = any;
export interface GatewayDeps {
  env: (name: string) => string;
  fetchFn: typeof fetch;
  clientSessionId?: string | null;
  userAgent?: string | null;
  skipThankYou?: boolean;
  now?: () => Date;
  assertPayableSchedule?: (bookingId: string) => Promise<void>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_LEASE_MS = 30000;
const recoveryError = () =>
  new BookingError(
    409,
    "payment_recovery_required",
    "Your payment is being checked. Please retry shortly; do not start another booking or pay again.",
  );

async function resolveLeadIdForBooking(db: Db, learnerId: string): Promise<string | null> {
  try {
    const { data: learner } = await db.from("Learner").select("phone").eq("id", learnerId).maybeSingle();
    const normalized = phoneToLast10(String(learner?.phone ?? ""));
    if (!normalized) return null;
    const lead = await findLeadByPhone(db as never, normalized);
    return lead?.id ? String(lead.id) : null;
  } catch {
    return null;
  }
}

async function emitGatewayFunnelEvent(
  db: Db,
  deps: GatewayDeps,
  args: {
    learnerId: string;
    eventName: "payment_initiated" | "payment_success";
    clientEventId: string;
    properties: Record<string, unknown>;
  },
): Promise<void> {
  try {
    const leadId = await resolveLeadIdForBooking(db, args.learnerId);
    await emitServerEvent(db as never, {
      eventName: args.eventName,
      clientSessionId: deps.clientSessionId ?? null,
      leadId,
      occurredAt: (deps.now ? deps.now() : new Date()).toISOString(),
      properties: args.properties,
      clientEventId: args.clientEventId,
      userAgent: deps.userAgent ?? null,
    });
  } catch (e) {
    console.error("bookingGateway: funnel_emit_failed", args.eventName, e instanceof Error ? e.message : e);
  }
}

import { funnelRazorpayEnv } from "./funnelRazorpayEnv.ts";

export async function requestGateway(deps: GatewayDeps, path: string, init: RequestInit = {}) {
  const key = deps.env("RAZORPAY_KEY_ID"), secret = deps.env("RAZORPAY_KEY_SECRET");
  if (!secret) throw new BookingError(503, "payment_not_configured", "Payment credentials are not configured.");
  try {
    const response = await deps.fetchFn(`https://api.razorpay.com/v1/${path}`, {
      ...init,
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Basic ${btoa(`${key}:${secret}`)}`,
        "Content-Type": "application/json",
      },
    });
    if (!response.ok) {
      console.error("bookingGateway: gateway HTTP error", path, response.status);
      throw new Error(`gateway response ${response.status}`);
    }
    return await response.json();
  } catch {
    // A timeout does not prove the gateway failed to create/capture the order.
    throw new BookingError(
      502,
      "payment_gateway_unavailable",
      "Unable to confirm the gateway response. Retry this booking; do not pay again.",
    );
  }
}

async function checkoutFor(db: Db, bookingId: string) {
  const { data, error } = await db.from("booking_gateway_orders").select("*").eq("booking_id", bookingId).maybeSingle();
  if (error) throw error;
  return data;
}

function orderResponse(row: any) {
  return {
    success: true,
    orderId: row.order_id,
    paymentId: row.id,
    amount: Math.round(Number(row.amount) * 100),
    currency: "INR",
    keyId: row.key_id,
    testMode: false,
    alreadyCompleted: row.status === "captured",
  };
}

async function recoverExistingOrderPayments(db: Db, row: any, deps: GatewayDeps) {
  const result = await requestGateway(deps, `orders/${encodeURIComponent(row.order_id)}/payments`);
  const captured = result.items?.find((p: any) => p.status === "captured");
  if (captured) {
    await completeBookingGatewayPayment(db, row, String(captured.id), deps);
    return orderResponse({ ...row, status: "captured" });
  }
  if (result.items?.some((p: any) => p.status === "authorized")) throw recoveryError();
  return null;
}

export async function createBookingGatewayOrder(
  db: Db,
  body: { bookingId?: string; learnerId?: unknown; installmentMode?: unknown },
  mode: string,
  deps: GatewayDeps,
) {
  if (!body.bookingId || !UUID.test(body.bookingId)) {
    throw new BookingError(422, "validation_error", "A valid booking is required.");
  }
  deps = { ...deps, env: funnelRazorpayEnv(deps.env, mode) };
  const keyId = deps.env("RAZORPAY_KEY_ID");
  assertGatewayKey(mode, keyId);
  if (!deps.env("RAZORPAY_KEY_SECRET")) {
    throw new BookingError(503, "payment_not_configured", "Payment credentials are not configured.");
  }
  const { data: booking, error } = await db.from("booking").select("*").eq("id", body.bookingId).single();
  if (error || !booking) throw new BookingError(404, "booking_not_found", "Booking not found.");
  if (booking.learner_id !== body.learnerId) {
    throw new BookingError(409, "booking_mismatch", "Booking does not match this learner.");
  }

  await assertLearnerHasNoCallbackLock(db, String(booking.learner_id));
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  let row = await checkoutFor(db, booking.id);
  assertExpectedPaymentPlan(booking, body.installmentMode, Boolean(row || booking.payment_plan_locked_at));
  let claimed = false;
  if (!row) {
    if (booking.status !== "created") {
      throw new BookingError(409, "booking_not_payable", "This booking is not awaiting payment.");
    }
    if (!booking.payment_enrollment_id) {
      throw new BookingError(
        409,
        "booking_checkout_not_ready",
        "This booking predates the payment setup. Please start a new booking.",
      );
    }
    await deps.assertPayableSchedule?.(booking.id);
    await lockBookingPaymentPlan(db, booking.id, booking.installment_mode);
    const { data, error: insertError } = await db
      .from("booking_gateway_orders")
      .insert({
        booking_id: booking.id,
        learner_id: booking.learner_id,
        enrollment_id: booking.payment_enrollment_id,
        amount: bookingCharge(booking),
        mode,
        key_id: keyId,
        attempt_expires_at: new Date(nowMs + ORDER_LEASE_MS).toISOString(),
      })
      .select("*")
      .single();
    if (insertError && insertError.code !== "23505") throw insertError;
    claimed = !insertError;
    row = data ?? (await checkoutFor(db, booking.id));
    if (!row) throw recoveryError();
  }
  if (row.mode !== mode || row.key_id !== keyId) {
    throw new BookingError(
      409,
      "payment_mode_changed",
      "This booking belongs to a different payment environment. Please contact the team.",
    );
  }
  if (row.status === "captured") return orderResponse(row);
  if (row.order_id) {
    // Recover a lost browser callback before offering the same order again.
    const recovered = await recoverExistingOrderPayments(db, row, deps);
    if (recovered) return recovered;
    await deps.assertPayableSchedule?.(booking.id);
    return orderResponse(row);
  }

  if (!claimed) await deps.assertPayableSchedule?.(booking.id);
  const receipt = `bkg_${row.id}`; // 40 characters; stable across retries.
  const orderPayload = {
    amount: Math.round(Number(row.amount) * 100),
    currency: "INR",
    receipt,
    notes: { purpose: "website_booking", booking_id: booking.id, checkout_id: row.id },
  };

  let order: any;
  let recoveredOrder = false;
  if (claimed) {
    order = await requestGateway(deps, "orders", { method: "POST", body: JSON.stringify(orderPayload) });
  } else {
    // An in-flight request owns order creation until its lease expires.
    const expiresAtMs = row.attempt_expires_at
      ? new Date(row.attempt_expires_at).getTime()
      : new Date(row.created_at).getTime() + ORDER_LEASE_MS;
    if (nowMs < expiresAtMs) throw recoveryError();

    // Atomically acquire the next lease so only one reconciler can inspect & retry.
    const nowIso = new Date(nowMs).toISOString();
    const nextExpiryIso = new Date(nowMs + ORDER_LEASE_MS).toISOString();
    const { data: leased, error: leaseError } = await db
      .from("booking_gateway_orders")
      .update({ attempt_expires_at: nextExpiryIso })
      .eq("id", row.id)
      .eq("status", "creating")
      .is("order_id", null)
      .lte("attempt_expires_at", nowIso)
      .select("*")
      .maybeSingle();
    if (leaseError) throw leaseError;
    if (!leased) throw recoveryError();

    // First look up the stable receipt: if the previous request timed out after Razorpay
    // created the order, adopt it instead of creating a duplicate order.
    const result = await requestGateway(deps, `orders?receipt=${encodeURIComponent(receipt)}`);
    const matches = (result.items ?? []).filter((o: any) => o.receipt === receipt);
    if (matches.length > 1) throw recoveryError();
    if (matches.length === 1) {
      order = matches[0];
      recoveredOrder = true;
    } else {
      // Gateway confirmed 0 orders exist for this receipt and the prior request's
      // timeout + lease have elapsed; safe to create the order once.
      order = await requestGateway(deps, "orders", { method: "POST", body: JSON.stringify(orderPayload) });
    }
  }

  if (
    typeof order?.id !== "string" ||
    !order.id.startsWith("order_") ||
    order.amount !== Math.round(Number(row.amount) * 100) ||
    order.currency !== "INR"
  ) {
    throw recoveryError();
  }

  const { error: saveError } = await db
    .from("booking_gateway_orders")
    .update({ order_id: order.id, status: "ready" })
    .eq("id", row.id)
    .eq("status", "creating");
  if (saveError) throw saveError;

  const readyRow = { ...row, order_id: order.id, status: "ready" };
  if (recoveredOrder) {
    const recovered = await recoverExistingOrderPayments(db, readyRow, deps);
    if (recovered) return recovered;
  }

  await emitGatewayFunnelEvent(db, deps, {
    learnerId: String(booking.learner_id),
    eventName: "payment_initiated",
    clientEventId: await deriveHashedClientEventId("pay-init", booking.id),
    properties: {
      installment_mode: String(booking.installment_mode ?? "full"),
      amount: Number(row.amount),
      gateway: "razorpay",
    },
  });

  return orderResponse(readyRow);
}

/** Used by both a signed checkout callback and the signed webhook. */
export async function completeBookingGatewayPayment(db: Db, row: any, gatewayPaymentId: string, deps: GatewayDeps) {
  const env = funnelRazorpayEnv(deps.env, row.mode);
  const keyId = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET");
  assertGatewayKey(row.mode, keyId);
  if (!secret || row.key_id !== keyId) {
    throw new BookingError(503, "payment_not_configured", "Payment keys do not match this order.");
  }
  await verifyCapturedPayment({
    orderId: row.order_id,
    paymentId: gatewayPaymentId,
    amount: Number(row.amount),
    keyId,
    secret,
    fetchFn: deps.fetchFn,
  });
  const { data: booking, error } = await db
    .from("booking")
    .select("case_type, course_id, addon_ids, installment_mode, rto_lines")
    .eq("id", row.booking_id)
    .single();
  if (error) throw error;
  let codes = purchasedRtoCodes(booking.rto_lines);
  if (codes === null && booking.addon_ids?.length) {
    const { data, error: addonError } = await db.from("booking_addons").select("code").in("id", booking.addon_ids);
    if (addonError) throw addonError;
    codes = (data ?? []).map((a: any) => String(a.code)).filter((c: string) => c.startsWith("rto_"));
  }
  codes ??= [];
  const { data, error: completionError } = await db.rpc("complete_booking_gateway_payment", {
    p_checkout_id: row.id,
    p_order_id: row.order_id,
    p_gateway_payment_id: gatewayPaymentId,
    p_services: llServicesFor(codes, [], { includeClasses: booking.case_type !== "rto_only" && Boolean(booking.course_id) }),
    p_pipeline_note: pipelineOpenedNote(codes),
  });
  if (completionError) throw completionError;

  if (data?.alreadyCompleted !== true) {
    await emitGatewayFunnelEvent(db, deps, {
      learnerId: String(row.learner_id),
      eventName: "payment_success",
      clientEventId: await deriveHashedClientEventId("pay-ok", row.id),
      properties: {
        installment_mode: String(booking.installment_mode ?? "full"),
        amount: Number(row.amount),
        gateway: "razorpay",
        payment_id: row.id,
      },
    });

    if (!deps.skipThankYou && db.functions?.invoke) {
      try {
        const { error: msgError } = await db.functions.invoke("send-message", {
          body: {
            message_type: THANK_YOU_MESSAGE_TYPE,
            learner_id: String(row.learner_id),
            payment_amount: Number(row.amount),
          },
        });
        if (msgError) throw msgError;
      } catch (msgErr) {
        console.error(
          "bookingGateway: thank-you message failed",
          msgErr instanceof Error ? msgErr.message : String(msgErr),
        );
      }
    }
  }

  return data;
}

export async function verifyBookingGatewayPayment(
  db: Db,
  body: {
    bookingId?: string;
    paymentId?: unknown;
    razorpay_order_id?: unknown;
    razorpay_payment_id?: unknown;
    razorpay_signature?: unknown;
  },
  deps: GatewayDeps,
) {
  if (!body.bookingId || !UUID.test(body.bookingId)) {
    throw new BookingError(422, "validation_error", "A valid booking is required.");
  }
  const row = await checkoutFor(db, body.bookingId);
  if (!row || row.id !== body.paymentId || row.order_id !== body.razorpay_order_id || typeof body.razorpay_payment_id !== "string") {
    throw new BookingError(409, "payment_mismatch", "This payment does not match the booking.");
  }
  if (!(await verifyGatewaySignature(`${row.order_id}|${body.razorpay_payment_id}`, body.razorpay_signature, funnelRazorpayEnv(deps.env, row.mode)("RAZORPAY_KEY_SECRET")))) {
    throw new BookingError(409, "payment_verification_failed", "Payment signature verification failed.");
  }
  return await completeBookingGatewayPayment(db, row, body.razorpay_payment_id, deps);
}
