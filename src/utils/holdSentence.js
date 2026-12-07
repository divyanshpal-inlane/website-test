/** How long a customer's chosen times are held, in words, from the real setting (booking_flow.hold_minutes). Never a typed-in number. */
export function holdSentence(minutes) {
  return Number.isInteger(minutes) && minutes > 0 ? `they're held for only ${minutes} minutes` : "they're held for only a short time";
}
