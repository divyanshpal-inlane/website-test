// The call-back windows a visitor can pick after their Sales-callback request is noted. The server holds the same list
// (supabase/functions/_shared/callbackTimes.ts; a test keeps the two equal). A preference, not a promise.
export const CALLBACK_TIMES = [
  { key: "morning", label: "Morning (9 AM–12 PM)" },
  { key: "afternoon", label: "Afternoon (12–4 PM)" },
  { key: "evening", label: "Evening (4–8 PM)" },
  { key: "anytime", label: "Any time" },
];

/** "in the evening (4–8 PM)" / "at any time": the window as a phrase, for "We'll call you ...". */
export const callbackTimePhrase = (key) => {
  const t = CALLBACK_TIMES.find((x) => x.key === key);
  if (!t) return "";
  return t.key === "anytime" ? "at any time" : `in the ${t.label.charAt(0).toLowerCase()}${t.label.slice(1)}`;
};

export const callbackTimeLabel = (key) => CALLBACK_TIMES.find((t) => t.key === key)?.label || "";
