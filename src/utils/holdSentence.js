/** How long a customer's lessons are held, in words, from the real setting (booking_flow.hold_minutes). Never a typed-in number. */
export function holdSentence(minutes) {
  return Number.isInteger(minutes) && minutes > 0 ? `Lessons are held for ${minutes} minutes` : "Lessons are held for a short time";
}
