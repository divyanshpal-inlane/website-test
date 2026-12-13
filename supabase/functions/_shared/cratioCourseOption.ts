/**
 * Cratio's "Course Applicable" options are "<course> - Yes|No" where Yes = the customer still needs a full 4W driving licence. Our courses that have no
 * option there (the slopes courses) give an empty value; the course name stays in the note.
 */
export function cratioCourseOption(courseName: string | null | undefined, licence4W: string | null | undefined): string {
  const name = String(courseName ?? "").toLowerCase();
  if (!name || !licence4W || licence4W === "unknown") return "";
  const yn = licence4W === "dl" ? "No" : "Yes";
  if (name.includes("slope")) return "";
  if (name.includes("comprehensive") || name.includes("beginner")) return `Beginner course- License ${yn}`;
  const t = name.includes("traffic"), p = name.includes("parking"), fl = name.includes("flyover");
  if (t && p && fl) return `Traffic+Parking+Flyover - ${yn}`;
  if (t && p) return `Mini course-Traffic+Parking - ${yn}`;
  if (p && fl) return `Mini course-Parking+Flyover - ${yn}`;
  if (t && fl) return `Mini course-Traffic+Flyover - ${yn}`;
  if (t) return `Mini course Traffic - ${yn}`;
  if (fl) return `Mini course Flyover - ${yn}`;
  if (p) return `Mini course Parking - ${yn}`;
  return "";
}


