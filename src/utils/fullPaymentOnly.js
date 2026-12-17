/**
 * Courses that can only be paid in full (the Demo Lesson): no "pay half now" option.
 * Keep in step with `isFullPaymentOnlyCourse` in supabase/functions/_shared/pricing.ts.
 */
export const FULL_PAYMENT_ONLY_COURSE_PATTERN = /^demo/i;
export function isFullPaymentOnlyCourse(courseName) {
  return FULL_PAYMENT_ONLY_COURSE_PATTERN.test(String(courseName ?? "").trim());
}
