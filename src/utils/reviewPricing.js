// Match the backend's integer-paise installment split. Booking amounts are
// snapshots: never replace them with a newer catalogue/quote on a retry.
export function toPaise(value) {
  if (value == null || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : null;
}

export function paymentAmounts(total, mode, installment = null) {
  const totalPaise = toPaise(total);
  if (totalPaise == null || !["full", "first_half"].includes(mode)) return null;
  const first = installment
    ? toPaise(installment.installment1)
    : mode === "first_half" ? Math.round(totalPaise / 2) : totalPaise;
  const second = installment ? toPaise(installment.installment2) : totalPaise - first;
  if (first == null || second == null || first + second !== totalPaise) return null;
  if (mode === "full" && second !== 0) return null;
  return { total: totalPaise / 100, mode, payNow: first / 100, dueLater: second / 100 };
}

export function bookingPaymentAmounts(booking) {
  if (!booking?.amounts || !booking?.installment) return null;
  return paymentAmounts(booking.amounts.total, booking.installment.mode, booking.installment);
}

// An older booking-hold function can return a hold status (HTTP 200) instead
// of a saved split. Only replace the price snapshot with a confirmed plan.
export function validateBookingPaymentPlan(booking, plan, requestedMode) {
  const installment = plan?.installment;
  if (!installment || typeof plan.locked !== "boolean") return null;
  if (!plan.locked && requestedMode !== undefined && installment.mode !== requestedMode) return null;
  const amounts = paymentAmounts(booking?.amounts?.total, installment.mode, installment);
  const expected = paymentAmounts(booking?.amounts?.total, installment.mode);
  if (paymentAmountsChanged(amounts, expected)) return null;
  return plan;
}

export function paymentAmountsChanged(displayed, saved) {
  return !displayed || !saved || displayed.mode !== saved.mode ||
    ["total", "payNow", "dueLater"].some((key) => toPaise(displayed[key]) !== toPaise(saved[key]));
}

// The booking API returns saved fee totals, not individual add-on price
// snapshots. Group these fees rather than showing newer catalogue line prices.
export function bookingPriceQuote(booking) {
  if (!booking?.amounts) return null;
  const { base, addons, discount, total } = booking.amounts;
  return {
    includesClasses: Boolean(booking.courseId),
    course: booking.courseId ? { name: booking.courseName || "Driving classes", price: Number(base) } : null,
    lines: Number(addons) > 0 ? [{ code: "booked-services", name: "Licence services and add-ons", price: Number(addons), tag: "Booked" }] : [],
    summary: { discount: Number(discount), total: Number(total) },
  };
}
