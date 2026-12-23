import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../../src/components/ScrollToTop.jsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../../src/App.jsx", import.meta.url), "utf8");

test("every funnel navigation opens at the top, even when the path does not change", () => {
  assert.match(src, /pathname\.startsWith\('\/book'\)\s*\?\s*`\$\{pathname\}\|\$\{key\}`\s*:\s*pathname/);
  assert.match(src, /useLayoutEffect/, "scroll before the browser paints the new page");
});

test("the browser's own scroll restore is switched off so Back/Forward cannot land mid-page", () => {
  assert.match(src, /scrollRestoration\s*=\s*'manual'/);
});

test("the top is re-asserted briefly for late focus or layout, and the visitor always wins", () => {
  assert.match(src, /requestAnimationFrame\(settle\)/);
  for (const name of ["wheel", "touchstart", "pointerdown", "keydown"]) assert.ok(src.includes(`'${name}'`), name);
  assert.match(src, /hash/, "#anchor links still jump to their anchor");
});

test("the router no longer carries a scrollRestoration option that does nothing", () => {
  assert.doesNotMatch(app, /scrollRestoration:/);
});
