// An unpaid booking is made from ONE plan (its held lessons). When the customer goes back and changes anything that builds a
// different plan (start date, times, course), that booking no longer describes what they want: Review & pay must make a new
// one from the new plan instead of showing the old lessons. A paid booking is never discarded here.
export function isStaleUnpaidBooking(bookingResult) {
  return Boolean(bookingResult?.booking) && bookingResult.status !== "paid";
}
