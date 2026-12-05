// Client-side validation for the "Unlock course pricing" sheet.
//
// These rules mirror supabase/functions/_shared/priceGate.ts. They exist only so
// the customer gets instant, specific feedback. The server re-validates every
// field and is the authority. A client check passing is never sufficient.
//
// Pure: no DOM, no imports, so it is unit-testable under node:test.

const NAME_RE = /^[\p{L}][\p{L} .'-]*$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** The Indian mobile number as 10 digits, or null. Accepts +91 / 91 / 0 prefixes. */
export function normalizeIndianMobile(input) {
  if (typeof input !== "string") return null;
  let digits = input.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return digits;
}

/**
 * Validate the three fields. Returns `{ errors }` where `errors` maps a field
 * name to a customer-facing message. An empty object means the form is valid.
 */
export function validateUnlockForm({ name, phone, email }) {
  const errors = {};
  const trimmedName = String(name ?? "").trim().replace(/\s+/g, " ");
  if (trimmedName.length < 2) errors.name = "Please enter your full name.";
  else if (trimmedName.length > 80 || !NAME_RE.test(trimmedName)) {
    errors.name = "Use letters only, e.g. Asha Rao.";
  }

  if (normalizeIndianMobile(phone) === null) {
    errors.phone = "Enter a valid 10-digit mobile number.";
  }

  const trimmedEmail = String(email ?? "").trim();
  if (trimmedEmail.length === 0) errors.email = "Enter your email address.";
  else if (trimmedEmail.length > 200 || !EMAIL_RE.test(trimmedEmail)) {
    errors.email = "Enter a valid email, e.g. name@example.com.";
  }

  return errors;
}
