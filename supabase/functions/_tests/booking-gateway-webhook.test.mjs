import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  completeBookingGatewayPayment,
  createBookingGatewayOrder,
  verifyBookingGatewayPayment,
} from "../_shared/bookingGateway.ts";
import { readHeldBookingPaymentPlan } from "../_shared/bookingPaymentPlan.ts";
import { handleBookingWebhook } from "../_shared/bookingWebhook.ts";
import { releaseUnpaidOrderForPlanChange } from "../_shared/bookingPlanSwitch.ts";
import { createFakeFunnelDb } from "./support/fakeFunnelDb.mjs";

const LEARNER_ID = "11111111-1111-4111-8111-111111111111";
const COURSE_ID = "22222222-2222-4222-8222-222222222222";
const ENROLL_ID = "33333333-3333-4333-8333-333333333333";
const BOOKING_ID = "44444444-4444-4444-8444-444444444444";
const ADDON_ID = "55555555-5555-4555-8555-555555555555";
const SESSION_ID = "66666666-6666-4666-8666-666666666666";
const LEAD_ID = "77777777-7777-4777-8777-777777777777";

const sign = (payload, secret) => createHmac("sha256", secret).update(payload).digest("hex");

function setupWorld({
  caseType = "course_rto",
  installmentMode = "full",
  totalAmount = 10500,
  heldSlot = true,
  mode = "gateway_test",
  keyId = "rzp_test_abc",
  secret = "key_secret",
  webhookSecret = "wh_secret",
  fetchFn,
  nowMs = Date.parse("2026-12-07T10:00:00.000Z"),
} = {}) {
  const inst1 = installmentMode === "first_half" ? Math.round(totalAmount / 2) : totalAmount;
  const inst2 = installmentMode === "first_half" ? totalAmount - inst1 : 0;
  const db = createFakeFunnelDb({
    Learner: [{ id: LEARNER_ID, name: "Kiran", email: "kiran@example.com", phone: "9876543210" }],
    funnel_leads: [{ id: LEAD_ID, phone_normalized: "9876543210", name: "Kiran", email: "kiran@example.com", lead_state: "slot_engaged" }],
    lead_sessions: [{ id: "88888888-8888-4888-8888-888888888888", client_session_id: SESSION_ID, lead_id: LEAD_ID }],
    Courses: [{ id: COURSE_ID, name: "4W Complete", total_lessons: 10, duration: 10, price: 6500 }],
    booking_addons: [{ id: ADDON_ID, code: "rto_4w_ll_dl", name: "4W LL+DL", price: 4000 }],
    enrollment: [
      {
        id: ENROLL_ID,
        learner_id: LEARNER_ID,
        course_id: caseType === "rto_only" ? null : COURSE_ID,
        case_type: caseType === "classes_only" ? "classes_only" : caseType === "rto_only" ? "rto_only" : "lessons_with_rto",
        acquired_via_funnel: true,
        payment_id: null,
        status: "pending",
        payment_status: "pending",
        progress: caseType === "rto_only" ? {} : { type: "course", total_hours: 10 },
      },
    ],
    booking: [
      {
        id: BOOKING_ID,
        idempotency_key: "idem-12345",
        learner_id: LEARNER_ID,
        course_id: caseType === "rto_only" ? null : COURSE_ID,
        case_type: caseType,
        total_amount: totalAmount,
        installment_mode: installmentMode,
        installment1_amount: inst1,
        installment2_amount: inst2,
        addon_ids: caseType === "classes_only" ? null : [ADDON_ID],
        selected_slots: heldSlot ? [{ lesson: 1 }] : [],
        status: "created",
        payment_enrollment_id: ENROLL_ID,
      },
    ],
    Schedule: heldSlot
      ? [{ id: 1, learner_id: LEARNER_ID, course_id: COURSE_ID, booking_id: BOOKING_ID, status: "pending_payment" }]
      : [],
  });

  const envMap = {
    RAZORPAY_KEY_ID: keyId,
    RAZORPAY_KEY_SECRET: secret,
    RAZORPAY_WEBHOOK_SECRET: webhookSecret,
  };
  let currentNow = nowMs;
  const calls = [];
  const defaultFetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.endsWith("/v1/orders") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "order_gw_1", amount: inst1 * 100, currency: "INR", status: "created" }));
    }
    if (u.endsWith("/payments")) {
      return new Response(JSON.stringify({ items: [] }));
    }
    if (u.includes("/v1/orders/")) {
      return new Response(JSON.stringify({ id: "order_gw_1", amount: inst1 * 100, currency: "INR", status: "paid" }));
    }
    if (u.includes("/v1/payments/")) {
      return new Response(JSON.stringify({ id: "pay_gw_1", order_id: "order_gw_1", amount: inst1 * 100, currency: "INR", status: "captured" }));
    }
    return new Response("{}", { status: 404 });
  };

  const deps = {
    env: (n) => envMap[n] ?? "",
    fetchFn: fetchFn ?? defaultFetch,
    clientSessionId: SESSION_ID,
    userAgent: "test-agent",
    now: () => new Date(currentNow),
  };

  return {
    db,
    deps,
    calls,
    envMap,
    mode,
    advanceMs: (ms) => {
      currentNow += ms;
    },
  };
}

test("a stale instructor calendar cannot create or reopen an unpaid checkout", async () => {
  const w = setupWorld({});
  const body = { bookingId: BOOKING_ID, learnerId: LEARNER_ID };
  let blocked = true;
  const deps = { ...w.deps, assertPayableSchedule: async (id) => {
    assert.equal(id, BOOKING_ID);
    if (blocked) throw new Error("instructor unavailable");
  } };
  await assert.rejects(createBookingGatewayOrder(w.db.client, body, w.mode, deps), /instructor unavailable/);
  assert.equal(w.calls.length, 0);
  blocked = false;
  await createBookingGatewayOrder(w.db.client, body, w.mode, deps);
  blocked = true;
  await assert.rejects(createBookingGatewayOrder(w.db.client, body, w.mode, deps), /instructor unavailable/);
  assert.equal(w.calls.filter((call) => call.init?.method === "POST").length, 1);
});

test("only the session that converted the hold can read its saved payment split", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  w.db.tables.booking_slot_holds = [1, 2].map(id => ({
    id, status: "converted", converted_booking_id: BOOKING_ID, client_session_id: SESSION_ID,
  }));
  assert.equal(await readHeldBookingPaymentPlan(w.db.client, BOOKING_ID, LEAD_ID), null);
  assert.deepEqual(await readHeldBookingPaymentPlan(w.db.client, BOOKING_ID, SESSION_ID), {
    locked: false, installment: { mode: "first_half", installment1: 3500, installment2: 3500 },
  });
  w.db.tables.booking[0].payment_plan_locked_at = new Date().toISOString();
  assert.equal((await readHeldBookingPaymentPlan(w.db.client, BOOKING_ID, SESSION_ID)).locked, true);
});

test("checkout rejects a stale payment choice and locks the current split before creating an order", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  const createOrder = (installmentMode) => createBookingGatewayOrder(w.db.client, {
    bookingId: BOOKING_ID, learnerId: LEARNER_ID, installmentMode,
  }, w.mode, w.deps);
  await assert.rejects(createOrder("full"), error => {
    assert.equal(error.code, "payment_plan_changed");
    assert.deepEqual(error.details, {
      locked: false, installment: { mode: "first_half", installment1: 3500, installment2: 3500 },
    });
    return true;
  });
  assert.equal(w.calls.length, 0);
  assert.equal(w.db.tables.booking[0].payment_plan_locked_at, undefined);

  const order = await createOrder("first_half");
  assert.equal(order.amount, 350000);
  assert.ok(w.db.tables.booking[0].payment_plan_locked_at);
  await assert.rejects(createOrder("full"), error => error.code === "payment_plan_changed" && error.details.locked);
  assert.equal(w.calls.filter(({ init }) => init?.method === "POST").length, 1);
});

test("licence-first course with no held lessons captures only half and preserves the LL/DL workflow", async () => {
  const w = setupWorld({ caseType: "course_rto", installmentMode: "first_half", totalAmount: 14000, heldSlot: false });
  const booking = w.db.tables.booking[0];
  booking.qualification = { licences: { "4W": { status: "none" } } };
  booking.rto_lines = [{ code: "rto_4w_ll_dl" }];
  const order = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, w.mode, w.deps);
  assert.equal(order.amount, 700000);
  const posted = w.calls.find(c => c.init?.method === "POST" && c.url.endsWith("/v1/orders"));
  assert.equal(JSON.parse(posted.init.body).amount, 700000);
  const done = await completeBookingGatewayPayment(w.db.client, w.db.tables.booking_gateway_orders[0], "pay_gw_1", w.deps);
  assert.equal(done.success, true);
  const payment = w.db.tables.payment[0];
  assert.deepEqual([payment.amount, payment.installment_type, payment.installment2_amount], [7000, "first_half", 7000]);
  assert.equal(w.db.tables.enrollment[0].payment_status, "half_paid");
  assert.deepEqual(w.db.tables.enrollment[0].unlocked_lessons, [1]);
  assert.equal(w.db.tables.Schedule.length, 0);
  assert.deepEqual(new Set(w.db.tables.ll_applications[0].services), new Set(["rto_4w_ll_dl", "ll", "dl", "ll_4w", "dl_4w", "classes"]));
});

test("booking gateway creates order from persisted quote, emits payment_initiated, verifies signature + captured payment, and completes atomically", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 10500, heldSlot: true });
  const order = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, w.mode, w.deps);
  assert.equal(order.orderId, "order_gw_1");
  assert.equal(order.amount, 525000);
  assert.equal(order.keyId, "rzp_test_abc");
  assert.equal(order.alreadyCompleted, false);
  assert.ok(w.db.tables.lead_events.some((e) => e.event_name === "payment_initiated"));

  const sig = sign("order_gw_1|pay_gw_1", w.envMap.RAZORPAY_KEY_SECRET);
  const done = await verifyBookingGatewayPayment(
    w.db.client,
    {
      bookingId: BOOKING_ID,
      paymentId: order.paymentId,
      razorpay_order_id: "order_gw_1",
      razorpay_payment_id: "pay_gw_1",
      razorpay_signature: sig,
    },
    w.deps,
  );
  assert.equal(done.success, true);
  assert.equal(done.alreadyCompleted, false);
  assert.equal(w.db.tables.booking[0].status, "payment_completed");
  assert.equal(w.db.tables.enrollment[0].payment_status, "half_paid");
  assert.equal(w.db.tables.enrollment[0].status, "pending", "held schedule awaits Ops review");
  assert.deepEqual(w.db.tables.enrollment[0].unlocked_lessons, [1]);
  assert.equal(w.db.tables.ll_applications.length, 1);
  assert.ok(w.db.tables.lead_events.some((e) => e.event_name === "payment_success"));
  assert.ok(w.db.functionCalls.some((c) => c.name === "send-message"));
});

test("rejects wrong signatures, mismatched IDs, wrong amounts, currency, authorized-only, and wrong environment keys", async () => {
  const w = setupWorld();
  // Wrong environment key prefix
  await assert.rejects(
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "live", w.deps),
    (e) => e.code === "payment_not_configured",
  );
  // Mismatched learner
  await assert.rejects(
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: "99999999-9999-4999-8999-999999999999" }, "gateway_test", w.deps),
    (e) => e.code === "booking_mismatch",
  );

  const order = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  // Mode changed after order creation
  w.envMap.RAZORPAY_KEY_ID = "rzp_live_other";
  await assert.rejects(
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "live", w.deps),
    (e) => e.code === "payment_mode_changed",
  );
  w.envMap.RAZORPAY_KEY_ID = "rzp_test_abc";

  // Wrong signature
  await assert.rejects(
    verifyBookingGatewayPayment(
      w.db.client,
      { bookingId: BOOKING_ID, paymentId: order.paymentId, razorpay_order_id: "order_gw_1", razorpay_payment_id: "pay_gw_1", razorpay_signature: "0".repeat(64) },
      w.deps,
    ),
    (e) => e.code === "payment_verification_failed",
  );
  // Wrong paymentId / order_id
  const validSig = sign("order_gw_1|pay_gw_1", w.envMap.RAZORPAY_KEY_SECRET);
  await assert.rejects(
    verifyBookingGatewayPayment(
      w.db.client,
      { bookingId: BOOKING_ID, paymentId: "99999999-9999-4999-8999-999999999999", razorpay_order_id: "order_gw_1", razorpay_payment_id: "pay_gw_1", razorpay_signature: validSig },
      w.deps,
    ),
    (e) => e.code === "payment_mismatch",
  );

  // Authorized (uncaptured) payment rejected
  w.deps.fetchFn = async (url) => {
    if (String(url).includes("/v1/orders/")) return new Response(JSON.stringify({ id: "order_gw_1", amount: 1050000, currency: "INR", status: "attempted" }));
    return new Response(JSON.stringify({ id: "pay_gw_1", order_id: "order_gw_1", amount: 1050000, currency: "INR", status: "authorized" }));
  };
  await assert.rejects(
    verifyBookingGatewayPayment(
      w.db.client,
      { bookingId: BOOKING_ID, paymentId: order.paymentId, razorpay_order_id: "order_gw_1", razorpay_payment_id: "pay_gw_1", razorpay_signature: validSig },
      w.deps,
    ),
    (e) => e.code === "payment_verification_failed",
  );
  assert.equal(w.db.tables.booking[0].status, "created");
  assert.equal(w.db.tables.payment.length, 0);
});

test("gateway timeout / API failure never marks payment successful", async () => {
  const w = setupWorld({
    fetchFn: async () => {
      throw new Error("network timeout");
    },
  });
  await assert.rejects(
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps),
    (e) => e.code === "payment_gateway_unavailable",
  );
  assert.equal(w.db.tables.booking_gateway_orders.length, 1);
  assert.equal(w.db.tables.booking_gateway_orders[0].status, "creating");
  assert.equal(w.db.tables.payment.length, 0);
});

test("reconciles stuck creating order after lease: adopts existing receipt order or safely retries POST when 0 exist", async () => {
  // Case 1: previous POST timed out AFTER Razorpay created order -> adopt by receipt without calling POST again
  const w1 = setupWorld({
    fetchFn: async () => {
      throw new Error("timeout after create");
    },
  });
  await assert.rejects(
    createBookingGatewayOrder(w1.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w1.deps),
    (e) => e.code === "payment_gateway_unavailable",
  );
  const claimId = w1.db.tables.booking_gateway_orders[0].id;
  // Immediate retry (< 30s lease) is held back
  await assert.rejects(
    createBookingGatewayOrder(w1.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w1.deps),
    (e) => e.code === "payment_recovery_required",
  );

  // Advance past 30s lease: receipt lookup finds the order
  w1.advanceMs(31_000);
  let postCount = 0;
  w1.deps.fetchFn = async (url, init) => {
    if (init?.method === "POST") postCount += 1;
    if (String(url).includes("orders?receipt=")) {
      return new Response(JSON.stringify({ items: [{ id: "order_adopted_9", receipt: `bkg_${claimId}`, amount: 1050000, currency: "INR" }] }));
    }
    if (String(url).endsWith("/payments")) return new Response(JSON.stringify({ items: [] }));
    return new Response("{}", { status: 404 });
  };
  const adopted = await createBookingGatewayOrder(w1.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w1.deps);
  assert.equal(adopted.orderId, "order_adopted_9");
  assert.equal(postCount, 0, "must not POST a duplicate order when receipt matched");

  // Case 2: previous POST failed before reaching Razorpay (0 orders on receipt) -> safely retries POST once
  const w2 = setupWorld({
    fetchFn: async () => new Response("down", { status: 503 }),
  });
  await assert.rejects(
    createBookingGatewayOrder(w2.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w2.deps),
    (e) => e.code === "payment_gateway_unavailable",
  );
  w2.advanceMs(31_000);
  let retryPosts = 0;
  w2.deps.fetchFn = async (url, init) => {
    if (String(url).includes("orders?receipt=")) return new Response(JSON.stringify({ items: [] }));
    if (String(url).endsWith("/v1/orders") && init?.method === "POST") {
      retryPosts += 1;
      return new Response(JSON.stringify({ id: "order_retried_1", amount: 1050000, currency: "INR" }));
    }
    return new Response("{}", { status: 404 });
  };
  const retried = await createBookingGatewayOrder(w2.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w2.deps);
  assert.equal(retried.orderId, "order_retried_1");
  assert.equal(retryPosts, 1);
});

test("lost browser callback recovers captured payment on createBookingGatewayOrder retry; authorized payment throws recovery_required", async () => {
  const w = setupWorld();
  const o1 = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);

  // Authorized only -> recovery required
  w.deps.fetchFn = async (url) => {
    if (String(url).endsWith("/payments")) return new Response(JSON.stringify({ items: [{ id: "pay_auth", status: "authorized" }] }));
    return new Response("{}");
  };
  await assert.rejects(
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps),
    (e) => e.code === "payment_recovery_required",
  );

  // Captured -> recovers & returns alreadyCompleted: true
  w.deps.fetchFn = async (url) => {
    if (String(url).endsWith("/payments")) return new Response(JSON.stringify({ items: [{ id: "pay_gw_1", status: "captured" }] }));
    if (String(url).includes("/v1/orders/")) return new Response(JSON.stringify({ id: "order_gw_1", amount: 1050000, currency: "INR", status: "paid" }));
    if (String(url).includes("/v1/payments/")) return new Response(JSON.stringify({ id: "pay_gw_1", order_id: "order_gw_1", amount: 1050000, currency: "INR", status: "captured" }));
    return new Response("{}");
  };
  const o2 = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  assert.equal(o2.orderId, o1.orderId);
  assert.equal(o2.alreadyCompleted, true);
  assert.equal(w.db.tables.booking[0].status, "payment_completed");
});

test("concurrent createBookingGatewayOrder calls never create duplicate orders", async () => {
  const w = setupWorld();
  const res = await Promise.allSettled([
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps),
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps),
    createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps),
  ]);
  const postOrders = w.calls.filter((c) => c.url.endsWith("/v1/orders") && c.init?.method === "POST");
  assert.equal(postOrders.length, 1);
  assert.equal(w.db.tables.booking_gateway_orders.length, 1);
  assert.ok(res.some((r) => r.status === "fulfilled" && r.value.orderId === "order_gw_1"));
});

test("webhook verifies signature, handles booking payment + confirm + onboarding email, ignores unknown orders, and retries failed confirm", async () => {
  const w = setupWorld();
  await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_gw_1", order_id: "order_gw_1" } } },
  });
  await assert.rejects(
    handleBookingWebhook(payload, "0".repeat(64), w.db.client, w.deps),
    (e) => e.code === "invalid_webhook_signature",
  );

  // Unknown order (hosted app) -> ignored
  const otherPayload = JSON.stringify({
    event: "order.paid",
    payload: { payment: { entity: { id: "pay_other", order_id: "order_hosted_app" } } },
  });
  assert.deepEqual(
    await handleBookingWebhook(otherPayload, sign(otherPayload, w.envMap.RAZORPAY_WEBHOOK_SECRET), w.db.client, w.deps),
    { received: true, ignored: true },
  );

  // Confirm failure returns retryable 503 while payment is recorded
  w.db.setFunctionsHandler(async (name) => {
    if (name === "confirm-booking") return { data: null, error: { message: "temp down" } };
    return { data: { success: true }, error: null };
  });
  await assert.rejects(
    handleBookingWebhook(payload, sign(payload, w.envMap.RAZORPAY_WEBHOOK_SECRET), w.db.client, w.deps),
    (e) => e.code === "confirmation_pending",
  );
  assert.equal(w.db.tables.booking[0].status, "payment_completed");

  // Retry succeeds and invokes confirm-booking + send-booking-onboarding-email
  const invoked = [];
  w.db.setFunctionsHandler(async (name, opts) => {
    invoked.push({ name, body: opts?.body });
    return { data: { success: true }, error: null };
  });
  const ok = await handleBookingWebhook(payload, sign(payload, w.envMap.RAZORPAY_WEBHOOK_SECRET), w.db.client, w.deps);
  assert.deepEqual(ok, { received: true });
  assert.deepEqual(invoked.map((i) => i.name), ["confirm-booking", "send-booking-onboarding-email"]);
});

test("webhook recovers DP shortage payments (funnel_dp_payments)", async () => {
  const SHORTAGE_ID = "99999999-9999-4999-8999-999999999991";
  const DP_PAY_ID = "99999999-9999-4999-8999-999999999992";
  const w = setupWorld();
  w.db.tables.app_settings.push({ key: "priority_hold", value: { enabled: true, amount: 1000, cratio_enabled: false } });
  w.db.tables.funnel_instructor_shortages.push({
    id: SHORTAGE_ID,
    client_session_id: SESSION_ID,
    lead_id: LEAD_ID,
    contact_name: "Kiran",
    contact_email: "kiran@example.com",
    phone_normalized: "9876543210",
    shortage_reason: "NO_ACTIVE_INSTRUCTOR",
    dp_amount: 1000,
    payment_status: "pending",
    cratio_status: "not_attempted",
    cratio_attempts: 0,
    status: "open",
    preferences: { startDate: "2026-12-20", flexible: true, windows: [], transmission: "manual", hasCar: false, notes: "" },
  });
  w.db.tables.funnel_dp_payments.push({
    id: DP_PAY_ID,
    shortage_id: SHORTAGE_ID,
    client_session_id: SESSION_ID,
    mode: "gateway_test",
    order_id: "order_dp_wh_1",
    amount: 1000,
    status: "created",
  });
  w.deps.fetchFn = async (url) => {
    if (String(url).includes("/v1/orders/")) return new Response(JSON.stringify({ id: "order_dp_wh_1", amount: 100000, currency: "INR", status: "paid" }));
    if (String(url).includes("/v1/payments/")) return new Response(JSON.stringify({ id: "pay_dp_wh_1", order_id: "order_dp_wh_1", amount: 100000, currency: "INR", status: "captured", method: "upi" }));
    return new Response("{}");
  };

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_dp_wh_1", order_id: "order_dp_wh_1" } } },
  });
  const res = await handleBookingWebhook(payload, sign(payload, w.envMap.RAZORPAY_WEBHOOK_SECRET), w.db.client, w.deps);
  assert.deepEqual(res, { received: true, kind: "dp" });
  assert.equal(w.db.tables.funnel_instructor_shortages[0].payment_status, "paid");
  assert.equal(w.db.tables.funnel_dp_payments[0].status, "captured");
  assert.ok(w.db.tables.lead_events.some((e) => e.event_name === "priority_hold_paid"));
});

//    switching full <-> half after closing Razorpay without paying                                                              
function withReleaseRpc(w) {
  const base = w.db.client;
  return {
    ...base,
    rpc: async (name, args) => {
      if (name !== "release_unpaid_booking_gateway_order") return base.rpc(name, args);
      const orders = w.db.tables.booking_gateway_orders ?? [];
      const row = orders.find((o) => o.booking_id === args.p_booking_id);
      if (!row) return { data: { released: false, reason: "no_order" }, error: null };
      if (row.status !== "ready") return { data: { released: false, reason: "order_" + row.status }, error: null };
      (w.db.tables.booking_gateway_order_archive ??= []).push({ booking_id: row.booking_id, order_id: row.order_id, original_row: { ...row } });
      w.db.tables.booking_gateway_orders = orders.filter((o) => o !== row);
      w.db.tables.booking[0].payment_plan_locked_at = null;
      return { data: { released: true, order_id: row.order_id }, error: null };
    },
  };
}
const paymentsFetch = (items) => async (url) => {
  if (String(url).endsWith("/payments")) return new Response(JSON.stringify({ items }));
  return new Response("{}", { status: 404 });
};

test("an unpaid Razorpay order is replaced when the customer switches plan, and the next payment gets the new amount", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  const first = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  assert.equal(first.amount, 350000);
  const client = withReleaseRpc(w);
  const out = await releaseUnpaidOrderForPlanChange(client, BOOKING_ID, "full", { env: w.deps.env, fetchFn: paymentsFetch([]) });
  assert.deepEqual(out, { released: true });
  assert.equal(w.db.tables.booking_gateway_orders.length, 0);
  assert.equal(w.db.tables.booking_gateway_order_archive[0].order_id, first.orderId);
  // the database function then saves the new split; a fresh order is created for it
  Object.assign(w.db.tables.booking[0], { installment_mode: "full", installment1_amount: 7000, installment2_amount: 0 });
  w.deps.fetchFn = async (url, init) => String(url).endsWith("/v1/orders") && init?.method === "POST"
    ? new Response(JSON.stringify({ id: "order_gw_full", amount: 700000, currency: "INR", status: "created" }))
    : new Response("{}", { status: 404 });
  const second = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID, installmentMode: "full" }, "gateway_test", w.deps);
  assert.equal(second.orderId, "order_gw_full");
  assert.equal(second.amount, 700000);
  assert.equal(w.db.tables.booking[0].id, BOOKING_ID);
  assert.equal(w.db.tables.Schedule[0].status, "pending_payment", "the held lessons are untouched");
});

test("plan switch is refused while the old order has a captured or authorized payment, or Razorpay cannot be reached", async () => {
  for (const [items, reason] of [[[{ id: "p1", status: "captured" }], "payment_received"], [[{ id: "p2", status: "authorized" }], "payment_received"]]) {
    const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
    await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
    const out = await releaseUnpaidOrderForPlanChange(withReleaseRpc(w), BOOKING_ID, "full", { env: w.deps.env, fetchFn: paymentsFetch(items) });
    assert.deepEqual(out, { released: false, reason });
    assert.equal(w.db.tables.booking_gateway_orders.length, 1);
  }
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  await assert.rejects(
    releaseUnpaidOrderForPlanChange(withReleaseRpc(w), BOOKING_ID, "full", { env: w.deps.env, fetchFn: async () => new Response("{}", { status: 500 }) }),
    (e) => e.code === "payment_gateway_unavailable",
  );
  assert.equal(w.db.tables.booking_gateway_orders.length, 1);
});

test("retrying the same plan keeps the same order, and a captured order is never released", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  const first = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  const same = await releaseUnpaidOrderForPlanChange(withReleaseRpc(w), BOOKING_ID, "first_half", { env: w.deps.env, fetchFn: paymentsFetch([]) });
  assert.deepEqual(same, { released: false, reason: "no_change" });
  const again = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  assert.equal(again.orderId, first.orderId);
  w.db.tables.booking_gateway_orders[0].status = "captured";
  const captured = await releaseUnpaidOrderForPlanChange(withReleaseRpc(w), BOOKING_ID, "full", { env: w.deps.env, fetchFn: paymentsFetch([]) });
  assert.deepEqual(captured, { released: false, reason: "order_captured" });
});

test("an unpaid order does not lock the saved plan, a captured or in-progress one does", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  w.db.tables.booking_slot_holds = [{ id: 1, status: "converted", converted_booking_id: BOOKING_ID, client_session_id: SESSION_ID }];
  await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  w.db.tables.booking[0].payment_plan_locked_at = new Date().toISOString();
  assert.equal((await readHeldBookingPaymentPlan(w.db.client, BOOKING_ID, SESSION_ID)).locked, false);
  w.db.tables.booking_gateway_orders[0].status = "captured";
  assert.equal((await readHeldBookingPaymentPlan(w.db.client, BOOKING_ID, SESSION_ID)).locked, true);
});

test("a late payment on a replaced order is recorded for Ops instead of being lost", async () => {
  const w = setupWorld({ installmentMode: "first_half", totalAmount: 7000 });
  const first = await createBookingGatewayOrder(w.db.client, { bookingId: BOOKING_ID, learnerId: LEARNER_ID }, "gateway_test", w.deps);
  await releaseUnpaidOrderForPlanChange(withReleaseRpc(w), BOOKING_ID, "full", { env: w.deps.env, fetchFn: paymentsFetch([]) });
  const payload = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_late", order_id: first.orderId } } } });
  const out = await handleBookingWebhook(payload, sign(payload, w.envMap.RAZORPAY_WEBHOOK_SECRET), w.db.client, w.deps);
  assert.deepEqual(out, { received: true, kind: "replaced_order" });
  assert.equal(w.db.tables.booking_gateway_order_archive[0].late_payment_id, "pay_late");
  assert.notEqual(w.db.tables.booking[0].status, "payment_completed");
});
