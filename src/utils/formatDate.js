const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The ONE date style of the funnel: "Mon, 14 Dec" (the year is added only when it is not this year, "Mon, 4 Jan 2027").
 * Name kept (formatLongDate) because it is used in several places.
 */
export function formatLongDate(iso, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || "")) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const thisYear = new Date(now.getTime() + 330 * 60000).getUTCFullYear();
  return `${weekday}, ${d} ${MONTHS[m - 1].slice(0, 3)}${y === thisYear ? "" : " " + y}`;
}

/** The ONE time style: 12-hour, "6:00 PM", from "18:00" or "18:00:00". Anything else is returned as it came. */
export function formatClock12(time) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(time ?? "").trim());
  if (!m) return String(time ?? "");
  const h = Number(m[1]);
  if (h > 23) return String(time);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}
