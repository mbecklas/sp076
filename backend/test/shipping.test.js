import test from 'node:test';
import assert from 'node:assert/strict';
import { shippingFor } from '../src/index.js';

const env = { SHIP_COUNTRIES_EU: 'NL,DE,GB', SHIP_COUNTRIES_WORLD: 'US, ch,GB', SHIPPING_EU_CENTS: '400', SHIPPING_WORLD_CENTS: '1000' };

test('EU + UK zone', () => {
  assert.deepEqual(shippingFor('eu', env), { cents: 400, countries: ['NL', 'DE', 'GB'] });
});

test('other zone never repeats an EU + UK country', () => {
  assert.deepEqual(shippingFor('world', env), { cents: 1000, countries: ['US', 'CH'] });
});

test('unknown zones are refused', () => {
  assert.equal(shippingFor('', env), null);
  assert.equal(shippingFor('NL', env), null);
  assert.equal(shippingFor(undefined, env), null);
});
