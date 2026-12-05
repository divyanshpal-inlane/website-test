// The customer's answer to "Do you have a 2W LL/DL?" (and, for a learner with no 4W licence who says yes, "same state?").
// A 2W fact, kept apart from every 4W field: a 4W licence status never changes it and it never changes a 4W status.
//
//   { has: true,  sameState: true | false }   has a 2W learner's or driving licence; issued in the home state or not
//   { has: true,  sameState: null }           has one; "same state?" not asked (a 4W DL holder is not asked it)
//   { has: false, sameState: null }           has none
//
// Pure: no Deno or database imports.

export interface TwoWheelerAnswer {
  has: boolean;
  sameState: boolean | null;
}

export type TwoWheelerValidation = { ok: true; value: TwoWheelerAnswer | null } | { ok: false; message: string };

/** `undefined` / `null` = not asked (fine, the older clients never send it). Anything else must be exactly the shape above. */
export function normalizeTwoWheelerAnswer(raw: unknown): TwoWheelerValidation {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: "Tell us whether you have a two-wheeler licence." };
  const o = raw as Record<string, unknown>;
  if (typeof o.has !== "boolean") return { ok: false, message: "Tell us whether you have a two-wheeler licence." };
  const same = o.sameState;
  if (same !== undefined && same !== null && typeof same !== "boolean") return { ok: false, message: "Tell us whether it was issued in the same state." };
  // "same state" only means something when they have a 2W licence; for "no licence" it is dropped, never trusted.
  return { ok: true, value: { has: o.has, sameState: o.has ? (typeof same === "boolean" ? same : null) : null } };
}
