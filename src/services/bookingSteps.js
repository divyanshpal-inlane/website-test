// Step 2 follows the journey the customer chose on step 1:
//   Classes only          -> course, instructor slots (+ the learner's licence if they hold none)
//   Classes + RTO         -> course, instructor slots, RTO services
//   RTO services only     -> RTO services (no course, no slots)
// The argument is the booking form; a bare has_a_DL value (the old signature) is still understood.
function journey(arg) {
  if (arg && typeof arg === "object") return arg.service || null;
  return null;
}

export function bookingStep2Label(arg) {
  const j = journey(arg);
  if (j === "RTO_ONLY") return "RTO services";
  if (j === "CLASSES_ONLY") return "Course & schedule";
  if (j === "CLASSES_AND_RTO") return "Course, schedule & RTO";
  return arg === true ? "Add-ons & Schedule" : "Add-ons";
}

export function bookingStep2Headline(arg) {
  const j = journey(arg);
  if (j === "RTO_ONLY") {
    return { title: "Choose your RTO services", subtitle: "We show only the services you are eligible for, with the price of each." };
  }
  if (j === "CLASSES_ONLY") {
    return { title: "Pick your course and schedule", subtitle: "Choose a course, then when your lessons should start." };
  }
  if (j === "CLASSES_AND_RTO") {
    return { title: "Pick your course, schedule and RTO services", subtitle: "Choose a course and your lesson times, then add the RTO services you need." };
  }
  if (arg === true) {
    return { title: "Add RTO services & pick your schedule", subtitle: "Add any RTO paperwork you need, then choose when your first lesson starts." };
  }
  return { title: "Add any RTO services you need", subtitle: "We'll assign your trainer and schedule your driving lessons after payment." };
}
