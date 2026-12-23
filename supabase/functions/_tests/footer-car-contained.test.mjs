import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../../../src/components/${p}`, import.meta.url), "utf8");

// The car starts 100px outside the right edge. Unclipped, that widens the page and phones zoom / re-layout while it drives.
for (const [file, car] of [["Footer.jsx", "carMove"], ["FAQ/BuyerFAQs.jsx", "buyerCarMove"]]) {
  test(`${file}: the moving car is clipped to its own strip`, () => {
    const src = read(file);
    const carAt = src.indexOf(`right-[-100px]`);
    assert.ok(carAt > 0, "car still starts off-screen");
    const before = src.slice(Math.max(0, carAt - 900), carAt);
    assert.match(before, /overflow(:|-)\s*"?hidden|overflow-hidden/, "an overflow-hidden wrapper surrounds the car");
    assert.match(before, /contain:\s*"paint"/, "painting is contained");
    assert.ok(src.includes(car), "animation unchanged");
  });
}
