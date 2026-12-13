import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getBookingRules } from "../../../src/services/bookingRules.js";

const rules = (paymentMode) => getBookingRules({ rules: { paymentMode } });

test("the booking payment switch uses the server's payment mode", () => {
  assert.equal(rules("test").paymentModuleEnabled, false);
  assert.equal(rules("gateway_test").paymentModuleEnabled, true);
  assert.equal(rules("live").paymentModuleEnabled, true);
  assert.equal(rules(undefined).paymentModuleEnabled, undefined);
  assert.equal(rules("invalid").paymentModuleEnabled, undefined);
});

test("review confirms without a gateway when the payment module is off", () => {
  const review = readFileSync(new URL("../../../src/pages/booking/ReviewPaymentPage.jsx", import.meta.url), "utf8");
  assert.match(review, /if \(paymentModuleEnabled === undefined\)\s*\{\s*throw/);
  assert.match(review, /if \(!paymentModuleEnabled\) \{\s*const approved = await approveBookingPayment[\s\S]*?await confirmBooking[\s\S]*?return;\s*\}[\s\S]*?const order = await createRazorpayOrder/);
});
