/** A mobile number as the customer should read it: "9000000720" -> "90000 00720" (a +91 / 91 / 0 prefix is dropped). Anything that is not a 10-digit number is returned as it came. */
export function formatPhone(input) {
  let d = String(input ?? "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? `${d.slice(0, 5)} ${d.slice(5)}` : String(input ?? "");
}
