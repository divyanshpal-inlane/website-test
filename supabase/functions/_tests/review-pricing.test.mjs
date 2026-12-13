import assert from "node:assert/strict";
import { test } from "node:test";
import { bookingPaymentAmounts, bookingPriceQuote, paymentAmounts, paymentAmountsChanged, toPaise } from "../../../src/utils/reviewPricing.js";
import { splitInstallment } from "../_shared/pricing.ts";

const booking = (total = 10500, mode = "first_half") => {
  const split = splitInstallment(toPaise(total), mode);
  return {
    courseId: "course", courseName: "Driving course",
    amounts: { base: total - 4000, addons: 4000, discount: 0, total },
    installment: { mode, installment1: split.installment1, installment2: split.installment2 },
  };
};

test("saved booking wins over later prices and persists over a reload", () => {
  const saved = JSON.parse(JSON.stringify(booking()));
  assert.equal(bookingPaymentAmounts(saved).total, 10500);
  assert.equal(bookingPaymentAmounts(saved).payNow, 5250);
  assert.equal(bookingPriceQuote(saved).summary.total, 10500);
  assert.ok(paymentAmountsChanged(paymentAmounts(11000, "first_half"), bookingPaymentAmounts(saved)));
  assert.ok(paymentAmountsChanged(paymentAmounts(10000, "first_half"), bookingPaymentAmounts(saved)));
});

test("all preview splits match backend paise rounding, including odd paise", () => {
  for (const total of [10500, 10501, 10500.01, 10500.99, 0.03]) {
    for (const mode of ["full", "first_half"]) {
      const backend = splitInstallment(toPaise(total), mode);
      const display = paymentAmounts(total, mode);
      assert.equal(display.payNow, backend.installment1);
      assert.equal(display.dueLater, backend.installment2);
      assert.equal(toPaise(display.payNow) + toPaise(display.dueLater), toPaise(total));
    }
  }
});

test("mode or installment changes require review even when the total is unchanged", () => {
  const saved = bookingPaymentAmounts(booking());
  assert.ok(paymentAmountsChanged(paymentAmounts(10500, "full"), saved));
  assert.ok(paymentAmountsChanged({ ...saved, payNow: 5000, dueLater: 5500 }, saved));
  assert.equal(paymentAmountsChanged(paymentAmounts(10500, "first_half"), saved), false);
});

test("malformed saved prices cannot silently fall back to live quotes", () => {
  assert.equal(bookingPaymentAmounts({}), null);
  assert.equal(bookingPaymentAmounts({ ...booking(), installment: null }), null);
  assert.equal(bookingPaymentAmounts({ ...booking(), installment: { mode: "first_half", installment1: 1, installment2: 1 } }), null);
  for (const value of [null, undefined, "", -1, NaN, Infinity]) assert.equal(paymentAmounts(value, "full"), null);
});

test("saved summary preserves course/add-on/discount totals, including RTO-only", () => {
  const saved = { ...booking(), amounts: { base: 7000, addons: 4000, discount: 500, total: 10500 } };
  const quote = bookingPriceQuote(saved);
  assert.equal(quote.course.price, 7000);
  assert.equal(quote.lines[0].price, 4000);
  assert.equal(quote.summary.discount, 500);
  assert.equal(quote.summary.total, 10500);
  const rto = bookingPriceQuote({ courseId: null, amounts: { base: 0, addons: 1500, discount: 0, total: 1500 } });
  assert.equal(rto.course, null);
  assert.equal(rto.lines[0].price, 1500);
  assert.equal(rto.summary.total, 1500);
});
