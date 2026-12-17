// The checks on the name and mobile number a visitor types (the sign-up window and the "Notify me" form). Plain JS so tests can import it.

const NAME_RE = /^[\p{L}][\p{L} .'-]*$/u;

/** 10-digit Indian mobile from what the visitor typed (+91 / 91 / 0 prefixes are fine), or "". */
export function cleanPhone(input) {
  let d = String(input || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : "";
}

/** The message for a mobile number that is not valid: a number that starts with 0-5 gets its own, kinder one. */
export function phoneError(input) {
  let d = String(input || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 && /^[0-5]/.test(d)) return "That doesn't look like an Indian mobile number";
  return "Enter a valid 10-digit mobile number";
}

export const normalizeCheckoutEmail = (value) => String(value ?? "").trim().toLowerCase();

export function checkoutEmailVerified(form, session) {
  const email = normalizeCheckoutEmail(form?.customer?.email);
  return Boolean(email && form?.checkoutEmailVerification?.session === session &&
    form.checkoutEmailVerification.email === email);
}

export function validateEntry({ name, phone }) {
  const errors = {};
  const n = String(name || "").trim().replace(/\s+/g, " ");
  if (n.length < 2 || n.length > 80 || !NAME_RE.test(n)) errors.name = "Please enter your name";
  if (!cleanPhone(phone)) errors.phone = phoneError(phone);
  return errors;
}

/**
 * What a mobile-number box holds: ONLY the 10 national digits ("+91" is shown beside the box, never typed).
 * Typing stops at 10 digits; a pasted or auto-filled "+91 98765 43210", "919876543210" or "09876543210" is trimmed to the 10 digits.
 */
export function sanitizePhoneInput(input) {
  let d = String(input ?? "").replace(/\D/g, "");
  if (d.length > 10 && d.startsWith("91")) d = d.slice(2);
  else if (d.length > 10 && d.startsWith("0")) d = d.slice(1);
  return d.slice(0, 10);
}
