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

test("'Not getting your preferred slot?' opens the confirmation; only 'Yes' sends the request", () => {
  const c = read("src/components/booking/PreferredSlotCallback.jsx");
  assert.match(c, /import CallbackConfirmDialog/);
  assert.match(c, /data-testid="slot-callback-button"[\s\S]{0,200}onClick=\{\(\) => setConfirming\(true\)\}|onClick=\{\(\) => setConfirming\(true\)\}[\s\S]{0,200}data-testid="slot-callback-button"/);
  assert.match(c, /<CallbackConfirmDialog[^>]*onConfirm=\{\(\) => void ask\(\)\}/);
  assert.equal((c.match(/requestSalesCallback\(/g) ?? []).length, 1, "one call, inside ask()");
  assert.match(c, /setConfirming\(false\);\s*\n\s*\}\;|await requestSalesCallback[\s\S]{0,120}setConfirming\(false\)/);
});

test("the Sales callback card (2W from another state) asks first and no longer sends on its own", () => {
  const c = read("src/components/booking/SalesCallbackCard.jsx");
  assert.match(c, /useState\("confirm"\)/);
  assert.match(c, /data-testid="callback-confirm-yes"/);
  assert.match(c, /data-testid="callback-confirm-no"/);
  // the request is sent by confirm(), never from an effect
  const effect = c.slice(c.indexOf("useEffect(() => {"), c.indexOf("const confirm"));
  assert.doesNotMatch(effect, /void send\(\)/);
  assert.match(c, /const confirm = \(\) => \{[\s\S]{0,300}void send\(\);/);
  assert.match(read("src/pages/booking/BookingFlowPage.jsx"), /Confirm that you'd like a callback to continue\./);
  assert.match(read("src/pages/booking/BookingFlowPage.jsx"), /disabled=\{onCallback \? !form\.callbackNoted \|\| savingCallback : !ready\}/, "Continue stays off until the request is confirmed and noted");
});
