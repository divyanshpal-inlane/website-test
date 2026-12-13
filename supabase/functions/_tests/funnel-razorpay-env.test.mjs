import assert from "node:assert/strict";
import { test } from "node:test";
import { funnelRazorpayEnv } from "../_shared/funnelRazorpayEnv.ts";

const keys = (env) => [env("RAZORPAY_KEY_ID"), env("RAZORPAY_KEY_SECRET")];
const lookup = (values) => (key) => values[key] ?? "";

test("funnel uses scoped test credentials without replacing the shared live pair", () => {
  const env = lookup({ RAZORPAY_KEY_ID: "rzp_live_example", RAZORPAY_KEY_SECRET: "live-example", FUNNEL_RAZORPAY_TEST_KEY_ID: "rzp_test_example", FUNNEL_RAZORPAY_TEST_KEY_SECRET: "test-example" });
  assert.deepEqual(keys(funnelRazorpayEnv(env, "gateway_test")), ["rzp_test_example", "test-example"]);
  assert.deepEqual(keys(funnelRazorpayEnv(env, "live")), ["rzp_live_example", "live-example"]);
});

test("missing scoped credentials never fall back to a shared live pair", () => {
  const shared = { RAZORPAY_KEY_ID: "rzp_live_example", RAZORPAY_KEY_SECRET: "live-example" };
  assert.deepEqual(keys(funnelRazorpayEnv(lookup(shared), "gateway_test")), ["", ""]);
  assert.deepEqual(keys(funnelRazorpayEnv(lookup({ ...shared, FUNNEL_RAZORPAY_TEST_KEY_ID: "rzp_test_example" }), "gateway_test")), ["rzp_test_example", ""]);
});
