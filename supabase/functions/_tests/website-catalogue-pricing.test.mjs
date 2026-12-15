import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeFunnelDb } from './support/fakeFunnelDb.mjs';
import { loadWebsiteCataloguePricing, readWebsiteCataloguePricing, websiteCoursePrice, websiteAddonPrice } from '../_shared/websiteCataloguePricing.ts';
import { loadRtoCatalogue } from '../_shared/rtoCatalogue.ts';
import { resolveRto } from '../_shared/rtoEngine.ts';
import { computeBookingAmounts } from '../_shared/pricing.ts';

const beginner = { id: 'beginner-id', price: 10000 };
const addon = { code: 'rto_4w_ll_dl', price: 3900 };
const priceSheet = { courses: { [beginner.id]: 7000 }, addons: { [addon.code]: 4000, rto_4w_ll: 1500 }, enabled_addons: ['rto_4w_ll'] };

const qualification = { service: 'CLASSES_AND_RTO', vehicles: ['4W'], licences: { '4W': { status: 'none', state: null } } };

test('Website overrides are scoped by ID/code and never mutate shared rows', () => {
  const scope = readWebsiteCataloguePricing(priceSheet);
  assert.equal(websiteCoursePrice(scope, beginner), 7000);
  assert.equal(websiteCoursePrice(scope, { id: 'unlisted', price: 3800 }), 3800);
  assert.equal(websiteAddonPrice(scope, addon), 4000);
  assert.equal(beginner.price, 10000);
  assert.equal(addon.price, 3900);
});

test('absent or invalid overrides preserve the catalogue prices', () => {
  for (const raw of [null, [], { courses: { [beginner.id]: -1 } }, { courses: { [beginner.id]: 1.234 } }]) {
    assert.equal(websiteCoursePrice(readWebsiteCataloguePricing(raw), beginner), 10000);
  }
});

test('Website LL and LL+DL pricing flows through the RTO engine without a duplicate LL charge', async () => {
  const db = createFakeFunnelDb({
    app_settings: [{ key: 'website_catalogue_pricing', value: priceSheet }],
    booking_addons: [
      { id: 'bundle', ...addon, active: true, vehicle_type: '4W', service_category: 'LL_TO_DL', bundles_ll: true },
      { id: 'll', code: 'rto_4w_ll', price: 1000, active: false, vehicle_type: '4W', service_category: 'LEARNING_LICENSE', price_is_placeholder: true },
    ],
  });
  const pricing = await loadWebsiteCataloguePricing(db.client, { origin: "https://testing.example", pilotOrigins: "https://testing.example" });
  assert.equal(websiteCoursePrice(await loadWebsiteCataloguePricing(db.client, { origin: "https://public.example", pilotOrigins: "https://testing.example" }), beginner), 10000);
  assert.equal(websiteCoursePrice(await loadWebsiteCataloguePricing(db.client), beginner), 10000);
  const { rows, rules } = await loadRtoCatalogue(db.client, pricing);
  assert.equal(rows.find(r => r.code === "rto_4w_ll").active, true);
  assert.equal((await loadRtoCatalogue(db.client)).rows.find(r => r.code === "rto_4w_ll").active, false);
  const coursePrice = websiteCoursePrice(pricing, beginner);
  for (const [code, fee, total] of [['rto_4w_ll', 1500, 8500], ['rto_4w_ll_dl', 4000, 11000]]) {
    const resolution = resolveRto(qualification, [code], rows, rules);
    assert.equal(resolution.rtoTotal, fee);
    assert.equal(computeBookingAmounts(coursePrice, resolution.lines.filter(l => !l.includedIn).map(l => l.price)).total, total);
  }
});
