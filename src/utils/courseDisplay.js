// How the courses and the licence help are NAMED and DESCRIBED to the customer (Marketing's wording).
// The names in the course list belong to the backend (Sales, Ops and the CRM use them too), so renaming there would change them
// everywhere. The funnel shows a display name and a one-line description instead; a course that is not listed keeps its own name
// (minus the old "Mini Course - " prefix) and its own description, so a new course never disappears or breaks.

const norm = (s) => String(s || "").toLowerCase().replace(/^mini course\s*-\s*/, "").replace(/\s*\+\s*/g, " + ").replace(/\s+/g, " ").trim();

const COURSES = {
  "comprehensive/beginner's course": ["Beginner Driving Course", "Never driven? Start here. First gear to Bengaluru traffic."],
  "demo class": ["Demo Lesson", "One hour with an instructor. Zero commitment."],
  parking: ["Parking", "Parallel, reverse and tight basements, sorted."],
  flyover: ["Flyover", "Merge, climb and exit without the panic."],
  slopes: ["Slopes", "Hill starts without rolling back."],
  traffic: ["Traffic", "Bumper-to-bumper calm for peak-hour roads."],
  "parking + flyover": ["Parking + Flyover", "The two big fears, one short module."],
  "slopes + parking": ["Slopes + Parking", "Inclines, ramps and tight spots."],
  "traffic + flyover": ["Traffic + Flyover", "City traffic and flyovers, together."],
  "traffic + parking": ["Traffic + Parking", "Get there, then park there."],
  "traffic + flyover + parking": ["Traffic + Flyover + Parking", "The full city-driving refresher."],
};

/** The name to show for a course name from the backend. */
export function displayCourseName(name) {
  const hit = COURSES[norm(name)];
  if (hit) return hit[0];
  return String(name || "").replace(/^\s*mini course\s*-\s*/i, "").trim();
}

/** The one-line description: the backend's when it has one, else Marketing's. */
export function displayCourseDescription(course) {
  const own = typeof course?.description === "string" ? course.description.trim() : "";
  if (own) return own;
  return COURSES[norm(course?.name)]?.[1] || "";
}

/** The course objects with the display name and description (everything else untouched). */
export function decorateCourses(courses) {
  return (courses || []).map((c) => ({ ...c, name: displayCourseName(c.name), description: displayCourseDescription(c) || c.description }));
}

/**
 * The order on the page: the featured course first (the caller picks it), then the Demo Lesson right below it, then the modules
 * from the shortest to the longest.
 */
export function orderModules(modules) {
  const lessons = (c) => Number(c.totalLessons || c.duration || 0);
  const isDemo = (c) => /^demo/i.test(String(c.name || ""));
  return [...modules].sort((a, b) => (isDemo(b) ? 1 : 0) - (isDemo(a) ? 1 : 0) || lessons(a) - lessons(b) || Number(a.price || 0) - Number(b.price || 0));
}

// ---- the licence help (the RTO services), by the server's code
const LICENCE = {
  rto_4w_ll_dl: { name: "Learner's + driving licence", description: "Start to finish: your learner's licence now, your driving licence test later." },
  rto_4w_ll: { name: "Learner's licence only", description: "We get your LL made; you handle the DL test." },
};

/** The server's licence offer / line with the display name and description. */
export function decorateLicenceItem(item) {
  const hit = item && LICENCE[item.code];
  return hit ? { ...item, name: hit.name, description: hit.description } : item;
}

/** A quote from the server with its licence offers and lines in the display wording. */
export function decorateQuote(quote) {
  if (!quote || typeof quote !== "object") return quote;
  return {
    ...quote,
    ...(Array.isArray(quote.offers) ? { offers: quote.offers.map(decorateLicenceItem) } : {}),
    ...(Array.isArray(quote.lines) ? { lines: quote.lines.map(decorateLicenceItem) } : {}),
  };
}
