import test from 'node:test';
import assert from 'node:assert/strict';
import { shippingFor } from '../src/index.js';

const env = { SHIP_COUNTRIES: 'NL,DE,GR,GB', SHIPPING_EU_CENTS: '400', SHIPPING_WORLD_CENTS: '1000' };

test('EU countries pay the EU rate, others the world rate', () => {
  assert.equal(shippingFor('NL', env), 400);
  assert.equal(shippingFor('gr', env), 400);
  assert.equal(shippingFor('GB', env), 1000);
});

test('countries the shop does not ship to are refused', () => {
  assert.equal(shippingFor('US', env), null);
  assert.equal(shippingFor('FR', env), null);   // EU, but not in SHIP_COUNTRIES
  assert.equal(shippingFor('', env), null);
  assert.equal(shippingFor(undefined, env), null);
});
