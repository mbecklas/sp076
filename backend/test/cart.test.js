// The crate: several hoodies in one checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCart, sessionItems, saleAlert } from '../src/index.js';

const env = { GELATO_ORDER_TYPE: 'draft' };

test('a crate of numbers and sizes is accepted', () => {
  assert.deepEqual(parseCart({ items: [{ edition: 42, size: 'm' }, { edition: 210, size: 'XL' }] }, env).items,
    [{ edition: 42, size: 'M' }, { edition: 210, size: 'XL' }]);
});

test('the old one-number request still works', () => {
  assert.deepEqual(parseCart({ edition: 7, size: 'S' }, env).items, [{ edition: 7, size: 'S' }]);
});

test('bad crates are refused', () => {
  assert.match(parseCart({ items: [] }, env).error, /empty/);
  assert.match(parseCart({ items: [1, 2, 3, 4, 5, 6].map(edition => ({ edition, size: 'M' })) }, env).error, /Up to 5/);
  assert.match(parseCart({ items: [{ edition: 42, size: 'M' }, { edition: 42, size: 'L' }] }, env).error, /twice/);
  assert.match(parseCart({ items: [{ edition: 150, size: 'M' }] }, env).error, /Pick a number/);
  assert.match(parseCart({ items: [{ edition: 42, size: 'XXL' }] }, env).error, /size for nº 042/);
  assert.match(parseCart({ items: [{ edition: 101, size: 'M' }, { edition: 42, size: 'M' }] }, env).error, /on its own/);
  assert.match(parseCart({ items: [{ edition: 101, size: 'M' }] }, { GELATO_ORDER_TYPE: 'order' }).error, /Pick a number/);
});

test('session metadata: new items list and old single number', () => {
  assert.deepEqual(sessionItems({ items: '42:M,210:L' }), [{ edition: 42, size: 'M' }, { edition: 210, size: 'L' }]);
  assert.deepEqual(sessionItems({ edition: '9', size: 'S' }), [{ edition: 9, size: 'S' }]);
  assert.deepEqual(sessionItems(undefined), []);
});

test('sale email for a crate lists every hoodie and the total once', () => {
  const base = { amount_total: 12400, currency: 'eur', reference: 'SP076-042-ABCD', name: 'Ana', email: 'a@example.com', address_json: '{}' };
  const m = saleAlert([{ ...base, edition: 42, size: 'M' }, { ...base, edition: 212, size: 'L' }], env, { gelatoId: 'g-1' });
  assert.equal(m.subject, 'SP076 sold: nº 042 (M), nº 212 (L)');
  assert.match(m.text, /nº 042\/100, size M\nnº 212, size L\nPaid 124\.00 EUR for 2 hoodies/);
});
