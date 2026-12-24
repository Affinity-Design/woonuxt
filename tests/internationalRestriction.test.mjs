import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {getItemsNotShippableTo} from '../shared/utils/internationalRestriction.mjs';

const oil = {productId: 159945, variationId: null, name: 'Bearing Oil'};
const skate = {productId: 1, variationId: 2, name: 'Skate'};

test('liquids are refused only outside the US and Canada', () => {
  assert.deepEqual(getItemsNotShippableTo('GB', [skate, oil, oil]), ['Bearing Oil']);
  assert.deepEqual(getItemsNotShippableTo(' fr ', [{productId: '97295', name: null}]), ['this item']);
  assert.deepEqual(getItemsNotShippableTo('DE', [{productId: 5, variationId: 98320, name: 'Refill'}]), ['Refill']);
  for (const country of ['CA', 'US', 'us', '', null, undefined]) assert.deepEqual(getItemsNotShippableTo(country, [oil]), []);
  assert.deepEqual(getItemsNotShippableTo('GB', [skate]), []);
  assert.deepEqual(getItemsNotShippableTo('GB', undefined), []);
});

test('checkout runs the check before stock validation and before the card is charged', async () => {
  const page = await readFile(new URL('../pages/checkout/index.vue', import.meta.url), 'utf8');
  const check = page.search(/getItemsNotShippableTo\(\s*deliveryAddress/);
  assert.ok(check > 0);
  assert.ok(check < page.indexOf("$fetch('/api/validate-stock'"));
  assert.ok(check < page.indexOf('helcimCardRef.value.processPayment()'));
});
