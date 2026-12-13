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
  if (j === "RTO_ONLY") return "Licence help";
  if (j === "CLASSES_ONLY") return "Course & schedule";
  if (j === "CLASSES_AND_RTO") return "Course, schedule & RTO";
  return arg === true ? "Licence help & schedule" : "Licence help";
}

export function bookingStep2Headline(arg) {
  const j = journey(arg);
  if (j === "RTO_ONLY") {
    return { title: "Choose your licence help", subtitle: "We show only the services you are eligible for, with the price of each." };
  }
  if (j === "CLASSES_ONLY") {
    return { title: "Pick your course", subtitle: "Then tell us when you're free. We'll build your schedule." };
  }
  if (j === "CLASSES_AND_RTO") {
    return { title: "Pick your course and times", subtitle: "Choose a course and your lesson times, then add the licence help you need." };
  }
  if (arg === true) {
    return { title: "Add licence help and pick your times", subtitle: "Add any licence help you need, then choose when your first lesson starts." };
  }
  return { title: "Add any licence help you need", subtitle: "We'll assign your instructor and schedule your driving lessons after payment." };
}
