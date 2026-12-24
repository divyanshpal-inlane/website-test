import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OVERLAY_STATES, WEBSITE_LESSON_STATES, isKnownWebsiteLessonStatus } from "../_shared/websiteLessonStates.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("the Website lesson life is described: paying -> tentative -> booked, everything else leaves the calendar", () => {
  assert.deepEqual(OVERLAY_STATES.sort(), ["pending_payment", "tentative"]);
  assert.equal(WEBSITE_LESSON_STATES.pending_payment.ops, "Website tentative hold");
  assert.equal(WEBSITE_LESSON_STATES.tentative.ops, "Tentative");
  assert.equal(isKnownWebsiteLessonStatus("on_hold"), false);
  assert.equal(isKnownWebsiteLessonStatus("booked"), true);
});

test("the Schedule statuses the funnel writes for a booking are all in the contract", () => {
  // review-booking approves/rejects tentative lessons; planEdit and change-booking-slot write pending_payment lessons
  const sources = [
    read("../review-booking/index.ts"),
    read("../_shared/planEdit.ts"),
    read("../change-booking-slot/index.ts"),
  ].join("\n");
  const statuses = new Set([...sources.matchAll(/status: ?"([a-z_]+)"/g)].map((m) => m[1]));
  // tables other than Schedule also use "active" / "completed" / "cancelled" words: only check the lesson-specific ones
  for (const lessonState of ["pending_payment", "tentative"]) {
    assert.equal(statuses.has(lessonState), true, `${lessonState} should still be written by the funnel`);
    assert.equal(isKnownWebsiteLessonStatus(lessonState), true);
  }
});

test("the contract document names every overlay state", () => {
  const doc = read("../../../docs/ops-visibility-contract.md");
  for (const state of OVERLAY_STATES) assert.match(doc, new RegExp("`" + state + "`"));
});
