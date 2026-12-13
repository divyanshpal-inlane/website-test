// Splitting a map address ("1777, near DCB Bank, Kurla West, Mumbai, Maharashtra 400070, India") into the area and the city,
// for "Lane isn't teaching in Kurla West, Mumbai just yet" and the waitlist tag ("waitlist · Mumbai").
// A guess from the text (the map gives us text only here): the city is the part just before the state; with no state in the text it
// is the last part. Anything that cannot be told is returned empty, never invented.

const STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jharkhand",
  "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan",
  "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal", "Delhi", "Chandigarh", "Puducherry",
  "Jammu and Kashmir", "Ladakh",
];
const isState = (part) => STATES.some((s) => part.toLowerCase().replace(/\s*\d{6}$/, "").trim() === s.toLowerCase());

export function cityAndArea(address) {
  const parts = String(address || "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^india$/i.test(p) && !/^\d{6}$/.test(p));
  if (parts.length === 0) return { area: "", city: "" };
  let at = parts.findIndex(isState);
  if (at < 0) at = parts.length;
  const city = at >= 1 ? parts[at - 1].replace(/\s*\d{6}$/, "").trim() : "";
  const area = at >= 2 ? parts[at - 2] : "";
  // a bare house / plot number is not an area
  return { area: /^[\d\W]+$/.test(area) ? "" : area, city };
}
