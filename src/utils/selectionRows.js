import { LL_SELF_ARRANGE_ENABLED, visibleInstructorName } from "../config/journey.js";
import { formatLongDate } from "./formatDate.js";
import { displayLocation, isPlaceName } from "./locationLabel.js";
import { DAYS_OF_WEEK, TIME_SLOT_LABELS } from "./priorityHoldPreferences.js";

const LICENCE_4W = { dl: "Car driving licence", ll: "Car learner's licence", none: "Not yet" };

/**
 * Everything the customer chose, read from the booking state, in Marketing's wording:
 *   Course · Licence help (or Learner's licence: Getting my own) · Car licence · Two-wheeler licence · Pickup · Starts · Days · Times.
 * A row with nothing chosen is left out, never made up.
 */
export function selectionRows(form, { rtoNames = [] } = {}) {
  const rows = [];
  const add = (key, label, value) => {
    if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return;
    rows.push({ key, label, value: Array.isArray(value) ? value.join(", ") : String(value) });
  };
  const status = form?.licences?.["4W"]?.status;
  const ownLl = LL_SELF_ARRANGE_ENABLED && form?.arrangesOwnLL === true && status === "none";

  add("course", "Course", form?.courseName || "");
  if (ownLl) add("ll-own", "Learner's licence", "Getting my own");
  else add("rto", "Licence help", rtoNames);
  // a customer who holds a car licence: "Licence: Car driving licence"; one who does not: "Car licence: Not yet" (+ the two-wheeler answer)
  add("licence", status === "none" ? "Car licence" : "Licence", LICENCE_4W[status] || "");
  if (status === "none") {
    const two = form?.twoWheeler || {};
    if (two.has === false) add("licence2w", "Two-wheeler licence", "No");
    if (two.has === true) add("licence2w", "Two-wheeler licence", two.sameState === true ? "Yes, issued in Karnataka" : "Yes");
  }
  add("location", "Pickup", isPlaceName(form?.areaName) ? form.areaName : displayLocation(form));

  const prefs = form?.learnerPrefs;
  if (prefs?.startDate) add("start", "Starts", formatLongDate(prefs.startDate));
  if (prefs) {
    if (prefs.flexible) {
      add("days", "Days", "Every day");
      add("times", "Times", "Any time");
    } else {
      const cells = (prefs.selection || []).map((k) => {
        const [day, ...rest] = String(k).split("-");
        return { day: Number(day), band: rest.join("-") };
      });
      const dayIdx = [...new Set(cells.map((c) => c.day))].sort((a, b) => a - b);
      const days = dayIdx.length === 7 ? ["Every day"] : dayIdx.map((d) => DAYS_OF_WEEK[d]).filter(Boolean);
      const bands = [...new Set(cells.map((c) => c.band))].map((b) => TIME_SLOT_LABELS[b]).filter(Boolean);
      add("days", "Days", days);
      add("times", "Times", bands);
    }
  }

  const names = [...new Set((form?.planPreview?.lessons || []).map((l) => visibleInstructorName(l.instructorName)).filter(Boolean))];
  add("instructor", "Instructor", names);
  return rows;
}
