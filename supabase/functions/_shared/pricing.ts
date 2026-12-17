// Pure pricing math. All arithmetic in integer paise to avoid float drift; the
// DB-facing rupee figures are emitted as two-decimal numbers / whole rupees.

export function rupeesToPaise(rupees: unknown): number {
  const n = Number(rupees);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

export function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

export interface BookingAmounts {
  basePaise: number;
  addonsPaise: number;
  discountPaise: number;
  totalPaise: number;
  base: number;
  addons: number;
  discount: number;
  total: number;
}

export function computeBookingAmounts(
  coursePriceRupees: number | string,
  addonPricesRupees: Array<number | string>,
  discountRupees: number | string = 0,
): BookingAmounts {
  const basePaise = rupeesToPaise(coursePriceRupees);
  const addonsPaise = (addonPricesRupees || []).reduce(
    (acc, p) => acc + rupeesToPaise(p),
    0,
  );
  const discountPaise = Math.min(
    rupeesToPaise(discountRupees),
    basePaise + addonsPaise,
  );
  const totalPaise = basePaise + addonsPaise - discountPaise;
  return {
    basePaise,
    addonsPaise,
    discountPaise,
    totalPaise,
    base: paiseToRupees(basePaise),
    addons: paiseToRupees(addonsPaise),
    discount: paiseToRupees(discountPaise),
    total: paiseToRupees(totalPaise),
  };
}

export interface InstallmentSplit {
  installmentMode: "full" | "first_half";
  installment1Paise: number;
  installment2Paise: number;
  installment1: number;
  installment2: number;
}

export function splitInstallment(
  totalPaise: number,
  mode: string,
): InstallmentSplit {
  if (mode === "first_half") {
    const installment1Paise = Math.round(totalPaise / 2);
    const installment2Paise = totalPaise - installment1Paise;
    return {
      installmentMode: "first_half",
      installment1Paise,
      installment2Paise,
      installment1: paiseToRupees(installment1Paise),
      installment2: paiseToRupees(installment2Paise),
    };
  }
  return {
    installmentMode: "full",
    installment1Paise: totalPaise,
    installment2Paise: 0,
    installment1: paiseToRupees(totalPaise),
    installment2: 0,
  };
}

/** Course bookings use the configured payment plans, even when the learner
 * needs a licence first. Standalone RTO has no first-lesson milestone.
 */
/**
 * Courses that can only be paid in full (no "pay half now" option): the Demo Lesson (one hour, a small fixed price).
 * Keep in step with `isFullPaymentOnlyCourse` in src/services/bookingRules.js.
 */
export const FULL_PAYMENT_ONLY_COURSE_PATTERN = /^demo/i;
export function isFullPaymentOnlyCourse(courseName: unknown): boolean {
  return FULL_PAYMENT_ONLY_COURSE_PATTERN.test(String(courseName ?? "").trim());
}

export function bookingInstallment(
  totalPaise: number,
  requested: unknown,
  configuredModes: readonly string[],
  rtoOnly: boolean,
): InstallmentSplit {
  const modes = rtoOnly ? ["full"] : configuredModes;
  const mode = typeof requested === "string" && modes.includes(requested) ? requested : modes[0] ?? "full";
  return splitInstallment(totalPaise, mode);
}

// New funnel: the first installment permits one class only.
export function getHalfPaymentLessons(totalHours: number): number[] {
  return totalHours > 0 ? [1] : [];
}
