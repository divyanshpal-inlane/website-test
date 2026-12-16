// Every callback request is confirmed first: nothing is sent until the visitor says "Call me back".
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("the confirmation dialog: accessible, can be dismissed, never sends by itself", () => {
  const d = read("src/components/booking/CallbackConfirmDialog.jsx");
  assert.match(d, /role="dialog"/);
  assert.match(d, /aria-modal="true"/);
  assert.match(d, /aria-labelledby=\{titleId\}/);
  assert.match(d, /e\.key === "Escape" && !busyRef\.current/);
  assert.match(d, /Request a callback\?/);
  assert.match(d, /We will not call you unless you say yes/);
  assert.match(d, /Call me back/);
  assert.match(d, /Not now/);
  assert.doesNotMatch(d, /requestSalesCallback|setCallbackTime/, "the dialog only asks; the caller sends");
});

test("both callback entry points share the same two-field popup and submit flow", () => {
  const schedule = read("src/components/booking/PreferredSlotCallback.jsx");
  const expert = read("src/components/booking/TalkToExpertButton.jsx");
  const shared = read("src/components/booking/CallbackRequestButton.jsx");
  assert.match(schedule, /<CallbackRequestButton origin="schedule"/);
  assert.match(expert, /<CallbackRequestButton origin="expert"/);
  assert.equal((shared.match(/<input\b/g) ?? []).length, 2);
  assert.match(shared, /Phone Number/);
  assert.match(shared, />Name\s/);
  assert.match(shared, /await requestSalesCallback[\s\S]*?navigate\("\/book\/callback-thanks"/);
});

test("the out-of-state callback uses the shared prefilled form, with no request on opening or declining", () => {
  const card = read("src/components/booking/SalesCallbackCard.jsx");
  const shared = read("src/components/booking/CallbackRequestButton.jsx");
  assert.match(card, /<CallbackRequestButton\s+origin="licence"\s+reason=\{reason\}\s+answers=\{answers\}/);
  assert.match(card, /data-testid="callback-confirm-no"/);
  assert.doesNotMatch(card, /requestSalesCallback|setCallbackTime/);
  assert.match(shared, /setValues\(\{ name: form\?\.customer\?\.name \|\| "", phone: form\?\.customer\?\.phone \|\| "" \}\)/);
  assert.match(shared, /await requestSalesCallback\(\{ reason, answers, origin, bookingContext:/);
});

test("expert and slot callbacks confirm in a popup and keep the journey open; licence callbacks still end it", () => {
  const shared = read("src/components/booking/CallbackRequestButton.jsx");
  assert.match(shared, /const keepsJourneyOpen = origin === "expert" \|\| origin === "schedule"/);
  assert.match(shared, /if \(keepsJourneyOpen\) \{\s*setConfirmed\(\{ name, phone \}\);\s*return;\s*\}\s*navigate\("\/book\/callback-thanks"/);
  assert.match(shared, /You'll get a call shortly/);
  assert.match(shared, /data-testid="callback-confirmed-continue"/);
  assert.match(shared, /keep exploring and booking/);
});
