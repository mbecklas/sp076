// Spreadconnect: the order payload, shipping choice, stock and webhook checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { orderBody, pickShippingType, soldOutFrom, verifySignature, readEvent, printFiles, isLive, positionFor } from '../src/spreadconnect.js';

const env = {
  PRICE_CENTS: '6000', CURRENCY: 'eur', SPREADCONNECT_PRODUCT_TYPE: '20', SPREADCONNECT_APPEARANCE: '2',
  SPREADCONNECT_SIZES: '{"S":2,"M":3,"L":4,"XL":5}',
};
const positions = {
  front: { 42: { offsetX: 266, offsetY: 33.5, width: 81.9, height: 116.2 }, 212: { offsetX: 250, offsetY: 30, width: 90, height: 100 } },
  back: { 42: { offsetX: 19.85, offsetY: 50, width: 349.5, height: 361 }, 212: { offsetX: 40, offsetY: 60, width: 310, height: 420 } },
};
const base = { reference: 'SP076-042-ABCD', name: 'Ana Maria Silva', email: 'ana@example.com', phone: '+351900000000',
  amount_total: 12400, currency: 'eur',
  address_json: JSON.stringify({ line1: 'Rua 1', line2: '2 esq', city: 'Lisboa', postal_code: '1000-001', country: 'PT', state: '' }) };
const rows = [{ ...base, edition: 42, size: 'M' }, { ...base, edition: 212, size: 'XL' }];
const urls = { 42: { front: 'https://f/42f', back: 'https://f/42b' }, 212: { front: 'https://f/212f', back: 'https://f/212b' } };

test('order body: one item per hoodie, positions, sizes, prices and address', () => {
  const b = orderBody(rows, env, urls, positions);
  assert.equal(b.externalOrderReference, 'SP076-042-ABCD');
  assert.equal(b.state, 'NEW');
  assert.equal(b.phone, '+351900000000');
  assert.deepEqual(b.orderItems, []);       // Spreadconnect refuses the order without it
  assert.equal(b.oneTimeItems.length, 2);
  const [a, c] = b.oneTimeItems;
  assert.equal(a.externalOrderItemReference, 'SP076-042-ABCD-042');
  assert.equal(a.productTypeId, 20);
  assert.equal(a.printType, 'DD');
  assert.deepEqual(a.quantityItems, [{ quantity: 1, sizeId: 3, appearanceId: 2 }]);
  assert.deepEqual(c.quantityItems, [{ quantity: 1, sizeId: 5, appearanceId: 2 }]);
  assert.deepEqual(a.configurations[0], { image: { url: 'https://f/42f' }, view: 'FRONT', position: { offsetX: 266, offsetY: 33.5, width: 81.9, height: 116.2 } });
  assert.deepEqual(a.configurations[1], { image: { url: 'https://f/42b' }, view: 'BACK', position: { offsetX: 19.85, offsetY: 50, width: 349.5, height: 361 } });
  assert.equal(c.configurations[1].position.height, 420);      // each number has its own box
  assert.deepEqual(a.customerPricePerItem, { amount: 60, currency: 'EUR' });
  // 124.00 paid for two hoodies at 60.00: shipping was 4.00, charged once
  assert.deepEqual(b.shipping.customerPrice, { amount: 4, currency: 'EUR' });
  assert.deepEqual(b.shipping.address, { firstName: 'Ana', lastName: 'Maria Silva', street: 'Rua 1', streetAnnex: '2 esq',
    city: 'Lisboa', zipCode: '1000-001', state: '', country: 'PT' });
});

test('order body refuses a size it has no id for', () => {
  assert.throws(() => orderBody([{ ...base, edition: 42, size: 'XXL' }], env, urls, positions), /XXL/);
});

test('positions: a missing, broken or oversized box stops the order', () => {
  assert.throws(() => orderBody([{ ...base, edition: 7, size: 'M' }], env, { 7: { front: 'a', back: 'b' } }, positions), /No front print position for nº 007/);
  assert.throws(() => positionFor({ front: { 5: { offsetX: 1, offsetY: 1, width: 'x', height: 2 } } }, 5, 'front'), /Bad front/);
  assert.throws(() => positionFor({ back: { 5: { offsetX: 0, offsetY: 0, width: 350, height: 400 } } }, 5, 'back'), /over the 349.5 x 449.5/);
  assert.throws(() => positionFor({ back: { 5: { offsetX: 0, offsetY: 0, width: 300, height: 449.6 } } }, 5, 'back'), /over/);
  assert.deepEqual(positionFor({ back: { 101: { offsetX: '19.64', offsetY: 50.73, width: 349.5, height: 360.32 } } }, 101, 'back'),
    { offsetX: 19.64, offsetY: 50.73, width: 349.5, height: 360.32 });
});

test('print files live under prints/spreadconnect', () => {
  assert.deepEqual(printFiles(7), { front: 'spreadconnect/front/SP076-007-front.png', back: 'spreadconnect/back/SP076-007-back.png' });
});

test('live only when PRINT_ORDERS says so', () => {
  assert.equal(isLive({}), false);
  assert.equal(isLive({ PRINT_ORDERS: 'draft' }), false);
  assert.equal(isLive({ PRINT_ORDERS: 'live' }), true);
});

test('shipping: the chosen id if offered, else the cheapest', () => {
  const types = [{ id: '29', price: { amount: 6.5 } }, { id: '31', price: { amount: 4.2 } }, { id: '40', price: { amount: 12 } }];
  assert.equal(pickShippingType(types, '').id, '31');
  assert.equal(pickShippingType(types, '40').id, '40');
  assert.equal(pickShippingType(types, '99').id, '31');
  assert.equal(pickShippingType([], ''), null);
});

test('sold-out sizes for our colour only', () => {
  const data = { variants: [
    { appearanceId: '2', sizeId: '2', stock: 0 }, { appearanceId: '2', sizeId: '3', stock: 14 },
    { appearanceId: 2, sizeId: 4, stock: 3 }, { appearanceId: '1', sizeId: '5', stock: 0 },
  ] };
  assert.deepEqual(soldOutFrom(data, env), ['S']);        // XL black is not listed, so it isn't blocked
  assert.deepEqual(soldOutFrom(null, env), []);
});

test('webhook signature: Base64 HMAC-SHA256 of the raw body', async () => {
  const raw = '{"eventType":"Shipment.sent","data":{}}';
  const sig = createHmac('sha256', 's3cret').update(raw).digest('base64');
  assert.equal(await verifySignature(raw, sig, 's3cret'), true);
  assert.equal(await verifySignature(raw + ' ', sig, 's3cret'), false);
  assert.equal(await verifySignature(raw, sig, 'other'), false);
  assert.equal(await verifySignature(raw, null, 's3cret'), false);
  assert.equal(await verifySignature(raw, sig, ''), false);
});

test('events: shipment tracking, order reference and reason', () => {
  const sent = readEvent({ eventType: 'Shipment.sent', data: { pointOfSaleId: '1', shipment: { orderId: 77, externalOrderReference: 'SP076-042-ABCD',
    tracking: [{ code: 'JJD0001', url: 'https://track/JJD0001' }] } } });
  assert.deepEqual(sent, { type: 'Shipment.sent', ref: 'SP076-042-ABCD', orderId: '77', tracking: { url: 'https://track/JJD0001', code: 'JJD0001' }, reason: null });
  const needs = readEvent({ eventType: 'Order.needs-action', data: { errorReason: 'Invalid address', order: { id: 77, externalOrderReference: 'R' } } });
  assert.equal(needs.reason, 'Invalid address');
  assert.equal(needs.orderId, '77');
  assert.equal(readEvent({}).ref, null);
});
