import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("paying again after closing Razorpay is not blocked when the tab lost its funnel session", () => {
  const page = readFileSync(new URL("../../../src/pages/booking/ReviewPaymentPage.jsx", import.meta.url), "utf8");
  assert.match(page, /await checkFunnelPurchase\(\)\.catch\(\(e\) => \{ if \(e\?\.code !== "lead_required"\) throw e; \}\);\s*const payment = await openCheckout/);
});
