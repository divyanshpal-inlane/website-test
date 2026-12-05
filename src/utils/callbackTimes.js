// The call-back windows a visitor can pick after their Sales-callback request is noted. The server holds the same list
// (supabase/functions/_shared/callbackTimes.ts; a test keeps the two equal). A preference, not a promise.
export const CALLBACK_TIMES = [
  { key: "morning", label: "Morning (9 AM - 12 PM)" },
  { key: "afternoon", label: "Afternoon (12 PM - 4 PM)" },
  { key: "evening", label: "Evening (4 PM - 8 PM)" },
  { key: "anytime", label: "Any time" },
];

export const callbackTimeLabel = (key) => CALLBACK_TIMES.find((t) => t.key === key)?.label || "";
