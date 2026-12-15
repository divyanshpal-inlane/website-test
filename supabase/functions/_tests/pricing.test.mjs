import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeBookingAmounts,
  splitInstallment,
  bookingInstallment,
  getHalfPaymentLessons,
  rupeesToPaise,
} from "../_shared/pricing.ts";

test("rupeesToPaise avoids float drift", () => {
  assert.equal(rupeesToPaise(0.1), 10);
  assert.equal(rupeesToPaise("400"), 40000);
  assert.equal(rupeesToPaise(-5), 0);
});

test("course + licence uses 50/50 when enabled; standalone RTO and disabled 50/50 stay full", () => {
  const modes = ["full", "first_half"];
  const half = bookingInstallment(1400000, "first_half", modes, false);
  assert.deepEqual([half.installmentMode, half.installment1, half.installment2], ["first_half", 7000, 7000]);
  for (const full of [
    bookingInstallment(1400000, "first_half", ["full"], false),
    bookingInstallment(1400000, "first_half", modes, true),
  ]) assert.deepEqual([full.installmentMode, full.installment1, full.installment2], ["full", 14000, 0]);
});

test("splitInstallment: even totals split into two equal halves (paise)", () => {
  assert.equal(splitInstallment(60000, "first_half").installment1, 300);
  assert.equal(splitInstallment(60000, "first_half").installment2, 300);
});

test("splitInstallment: odd totals keep paise in one half", () => {
  const a = splitInstallment(15000, "first_half");
  assert.equal(a.installment1, 75);
  assert.equal(a.installment2, 75);
});

test("splitInstallment: full mode uses a single installment", () => {
  const a = splitInstallment(60000, "full");
  assert.equal(a.installment1, 600);
  assert.equal(a.installment2, 0);
  assert.equal(a.installmentMode, "full");
});

test("computeBookingAmounts: base price, no add-ons or discount", () => {
  const r = computeBookingAmounts(500, []);
  assert.equal(r.base, 500);
  assert.equal(r.addons, 0);
  assert.equal(r.discount, 0);
  assert.equal(r.total, 500);
});

test("computeBookingAmounts: sums add-ons", () => {
  assert.equal(computeBookingAmounts(600, [400]).total, 1000);
});

test("computeBookingAmounts: clamps discount to the payable total", () => {
  const r = computeBookingAmounts(1000, [500], 2000);
  assert.equal(r.discount, 1500);
  assert.equal(r.total, 0);
});

test("getHalfPaymentLessons first installment: <=2h => [1]", () => {
  assert.deepEqual(getHalfPaymentLessons(2), [1]);
  assert.deepEqual(getHalfPaymentLessons(1), [1]);
});

test("getHalfPaymentLessons first installment: longer courses unlock only one class", () => {
  assert.deepEqual(getHalfPaymentLessons(3), [1]);
  assert.deepEqual(getHalfPaymentLessons(4), [1]);
  assert.deepEqual(getHalfPaymentLessons(6), [1]);
});