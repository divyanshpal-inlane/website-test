// The call-back windows a visitor can pick (the website shows the same list: src/utils/callbackTimes.js; a test keeps them equal).
// These are the customer's PREFERENCE, not a promise: Sales decides when it can call.
export const CALLBACK_TIMES = [
  { key: "morning", label: "Morning (9 AM - 12 PM)" },
  { key: "afternoon", label: "Afternoon (12 PM - 4 PM)" },
  { key: "evening", label: "Evening (4 PM - 8 PM)" },
  { key: "anytime", label: "Any time" },
] as const;
export type CallbackTime = (typeof CALLBACK_TIMES)[number]["key"];

export const isCallbackTime = (v: unknown): v is CallbackTime => CALLBACK_TIMES.some((t) => t.key === v);
export const callbackTimeLabel = (key: unknown): string | null => CALLBACK_TIMES.find((t) => t.key === key)?.label ?? null;
