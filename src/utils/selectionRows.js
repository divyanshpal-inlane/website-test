import { LL_SELF_ARRANGE_ENABLED, visibleInstructorName } from "../config/journey.js";
import { formatLongDate } from "./formatDate.js";
import { displayLocation } from "./locationLabel.js";
import { DAYS_OF_WEEK, TIME_SLOT_LABELS } from "./priorityHoldPreferences.js";

const LICENCE_4W = { dl: "Driving licence (4-wheeler)", ll: "Learner's licence (4-wheeler)", none: "No 4-wheeler licence yet" };
const SERVICE_LABEL = { CLASSES_ONLY: "Course", CLASSES_AND_RTO: "Course", RTO_ONLY: "RTO services" };

/** Everything the customer chose, read from the booking state. A row with nothing chosen is left out, never made up. */
export function selectionRows(form, { rtoNames = [] } = {}) {
  const rows = [];
  const add = (key, label, value) => {
    if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return;
    rows.push({ key, label, value: Array.isArray(value) ? value.join(", ") : String(value) });
  };

  add("service", "You chose", SERVICE_LABEL[form?.service] || "");
  add("course", "Course", form?.courseName || "");
  add("rto", "RTO services", rtoNames);
  add("location", "Pickup location", displayLocation(form));

  const status = form?.licences?.["4W"]?.status;
  add("licence", "Licence", LICENCE_4W[status] || "");
  if (status === "none") {
    const two = form?.twoWheeler || {};
    if (two.has === false) add("licence2w", "Two-wheeler licence", "None");
    if (two.has === true) add("licence2w", "Two-wheeler licence", two.sameState === true ? "Yes, issued in Karnataka" : "Yes");
    if (LL_SELF_ARRANGE_ENABLED && form?.arrangesOwnLL === true) add("ll-own", "Learner's Licence", "Bring my own LL");
  }

  const prefs = form?.learnerPrefs;
  if (prefs?.startDate) add("start", "Preferred start date", formatLongDate(prefs.startDate));
  if (prefs) {
    if (prefs.flexible) {
      add("days", "Training days", "Flexible: any day");
      add("times", "Time preference", "Flexible: any time");
    } else {
      const cells = (prefs.selection || []).map((k) => {
        const [day, ...rest] = String(k).split("-");
        return { day: Number(day), band: rest.join("-") };
      });
      const days = [...new Set(cells.map((c) => c.day))].sort((a, b) => a - b).map((d) => DAYS_OF_WEEK[d]).filter(Boolean);
      const bands = [...new Set(cells.map((c) => c.band))].map((b) => TIME_SLOT_LABELS[b]).filter(Boolean);
      add("days", "Training days", days);
      add("times", "Time preference", bands);
    }
  }

  const names = [...new Set((form?.planPreview?.lessons || []).map((l) => visibleInstructorName(l.instructorName)).filter(Boolean))];
  add("instructor", "Instructor", names);
  return rows;
}

