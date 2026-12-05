import { test } from "node:test";
import assert from "node:assert/strict";
import { DP_TIME_OPTIONS, MAX_WINDOWS, emptyDpPreferences, selectionToWindows, toDpPayload, validateDpPreferences } from "../../../src/utils/dpPreferences.js";
import { TIME_SLOTS } from "../../../src/utils/priorityHoldPreferences.js";
import { normalizeDpPreferences } from "../_shared/dpFlow.ts";

const T = "2026-11-29";
const ok = (over = {}) => ({ ...emptyDpPreferences(), startDate: "2026-12-24", selection: ["1-9-12"], ...over });

test("client validation: the same rules the server enforces", () => {
  assert.match(validateDpPreferences(emptyDpPreferences(), T), /start/i);
  assert.match(validateDpPreferences(ok({ startDate: "2026-11-01" }), T), /past/i);
  assert.equal(validateDpPreferences(ok(), T), "");
  assert.equal(validateDpPreferences(ok({ flexible: true, selection: [] }), T), "");
  assert.match(validateDpPreferences(ok({ selection: [] }), T), /at least one/i);
});

test("grid -> windows: adjacent bands merge, same-day-pattern days share a window, all seven days = any day", () => {
  // Mon + Wed 6-9 and 9-12 -> one 06:00-12:00 window for both days
  const w = selectionToWindows(["1-6-9", "1-9-12", "3-6-9", "3-9-12"]);
  assert.deepEqual(w, [{ days: ["mon", "wed"], start: "06:00", end: "12:00" }]);
  // a gap keeps two windows
  assert.deepEqual(selectionToWindows(["2-6-9", "2-15-18"]), [
    { days: ["tue"], start: "06:00", end: "09:00" },
    { days: ["tue"], start: "15:00", end: "18:00" },
  ]);
  // Sunday is index 0 and listed last (Monday first, like the learner app's week)
  assert.deepEqual(selectionToWindows(["0-6-9", "6-6-9"]), [{ days: ["sat", "sun"], start: "06:00", end: "09:00" }]);
  // every day, same band -> any day
  assert.deepEqual(selectionToWindows([0, 1, 2, 3, 4, 5, 6].map((d) => `${d}-18-21`)), [{ days: [], start: "18:00", end: "21:00" }]);
  assert.deepEqual(selectionToWindows([]), []);
});

test("every grid selection (even the worst case) becomes a payload the server accepts", () => {
  const all = [];
  for (let d = 0; d < 7; d++) for (const b of TIME_SLOTS) all.push(`${d}-${b}`);
  // worst case for window count: alternating bands, a different pattern on every day
  const alt = [];
  for (let d = 0; d < 7; d++) TIME_SLOTS.forEach((b, i) => { if ((i + d) % 2 === 0) alt.push(`${d}-${b}`); });
  const forms = [ok(), ok({ flexible: true }), ok({ selection: all }), ok({ selection: alt, transmission: "manual", hasCar: true, notes: " hi " })];
  for (const f of forms) {
    assert.equal(validateDpPreferences(f, T), "", JSON.stringify(f).slice(0, 80));
    const payload = toDpPayload(f);
    assert.ok(payload.windows.length <= MAX_WINDOWS);
    const r = normalizeDpPreferences(payload, T);
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.equal(normalizeDpPreferences(toDpPayload(ok({ selection: alt })), T).value.windows.length, toDpPayload(ok({ selection: alt })).windows.length);
});

test("time options are half-hours between 5 AM and 11 PM, each valid for the server", () => {
  assert.equal(DP_TIME_OPTIONS[0].label, "5:00 AM");
  assert.equal(DP_TIME_OPTIONS.at(-1).label, "11:00 PM");
  assert.equal(DP_TIME_OPTIONS.length, 37);
  const first = DP_TIME_OPTIONS[0].value, next = DP_TIME_OPTIONS[1].value;
  assert.equal(normalizeDpPreferences({ startDate: T, windows: [{ days: [], start: first, end: next }] }, T).ok, true);
});
