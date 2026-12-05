// The customer-side preference grid helpers, and their agreement with the server's list.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DAYS_OF_WEEK,
  TIME_SLOTS,
  TIME_SLOT_LABELS,
  isEverythingSelected,
  slotKey,
  summarisePreferences,
  toPreferencesPayload,
  toggleBand,
  toggleDay,
  toggleSlot,
  validatePreferences,
} from "../../../src/utils/priorityHoldPreferences.js";
import {
  DAYS_OF_WEEK as SERVER_DAYS,
  TIME_SLOTS as SERVER_SLOTS,
  TIME_SLOT_LABELS as SERVER_LABELS,
  normalizePreferences,
  summarisePreferences as serverSummary,
} from "../_shared/priorityHold.ts";

test("the grid is the learner app's: same days (Sunday = 0), same time bands, same labels as the server", () => {
  assert.deepEqual(DAYS_OF_WEEK, [...SERVER_DAYS]);
  assert.deepEqual(TIME_SLOTS, [...SERVER_SLOTS]);
  assert.deepEqual(TIME_SLOT_LABELS, SERVER_LABELS);
});

test("toggling a cell never mutates the previous selection", () => {
  const a = new Set();
  const b = toggleSlot(a, 4, "15-18");
  assert.equal(a.size, 0);
  assert.ok(b.has(slotKey(4, "15-18")));
  assert.equal(toggleSlot(b, 4, "15-18").size, 0);
});

test("a whole day, or a whole band, toggles at once; a second tap clears it", () => {
  const day = toggleDay(new Set(), 1);
  assert.equal(day.size, TIME_SLOTS.length);
  assert.equal(toggleDay(day, 1).size, 0);
  const band = toggleBand(new Set(), "15-18");
  assert.equal(band.size, 7);
  assert.equal(toggleBand(band, "15-18").size, 0);
  // a partially selected day completes first, instead of clearing
  const partial = toggleSlot(new Set(), 1, "6-9");
  assert.equal(toggleDay(partial, 1).size, TIME_SLOTS.length);
});

test("everything selected is flexible, sent as a flag and not as 49 cells", () => {
  let all = new Set();
  for (let d = 0; d < 7; d++) all = toggleDay(all, d);
  assert.ok(isEverythingSelected(all));
  assert.deepEqual(toPreferencesPayload(all, false), { flexible: true });
  assert.deepEqual(toPreferencesPayload(new Set(), true), { flexible: true });
});

test("the payload is sorted, and the server accepts exactly what the browser sends", () => {
  const sel = new Set([slotKey(5, "18-21"), slotKey(4, "15-18"), slotKey(1, "6-9")]);
  const payload = toPreferencesPayload(sel, false);
  assert.deepEqual(payload, {
    flexible: false,
    slots: [{ day: 1, timeSlot: "6-9" }, { day: 4, timeSlot: "15-18" }, { day: 5, timeSlot: "18-21" }],
  });
  const server = normalizePreferences(payload);
  assert.equal(server.ok, true);
  assert.deepEqual(server.value.slots, payload.slots);
});

test("the browser and the server write the same summary", () => {
  const sel = new Set([slotKey(4, "15-18"), slotKey(5, "15-18"), slotKey(5, "18-21")]);
  const payload = toPreferencesPayload(sel, false);
  assert.equal(summarisePreferences(sel, false), "Thu 3 PM - 6 PM; Fri 3 PM - 6 PM, 6 PM - 9 PM");
  assert.equal(summarisePreferences(sel, false), serverSummary(normalizePreferences(payload).value));
  assert.equal(summarisePreferences(new Set(), true), "Flexible - any day, any time");
});

test("a full day is summarised as 'all day' (browser and server agree)", () => {
  const sel = toggleDay(new Set([slotKey(4, "15-18")]), 6);
  assert.equal(summarisePreferences(sel, false), "Thu 3 PM - 6 PM; Sat all day");
  assert.equal(summarisePreferences(sel, false), serverSummary(normalizePreferences(toPreferencesPayload(sel, false)).value));
});

test("submitting with nothing selected is refused, flexible is fine", () => {
  assert.match(validatePreferences(new Set(), false), /at least one/);
  assert.equal(validatePreferences(new Set(), true), null);
  assert.equal(validatePreferences(new Set([slotKey(0, "6-9")]), false), null);
});

test("a garbage key is dropped instead of being sent", () => {
  const payload = toPreferencesPayload(new Set(["x-y", "9-99", slotKey(2, "9-12")]), false);
  assert.deepEqual(payload.slots, [{ day: 2, timeSlot: "9-12" }]);
});
