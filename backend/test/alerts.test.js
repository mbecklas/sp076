// The owner's sale and "Spreadconnect refused" emails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saleAlert, buildOwnerEmail } from '../src/index.js';

const order = { edition: 42, size: 'M', amount_total: 19200, currency: 'eur', reference: 'SP076-042-ABCD',
  name: 'Ana Silva', email: 'ana@example.com', address_json: JSON.stringify({ city: 'Lisboa', country: 'PT' }) };
const decode = raw => {
  const [head, body] = raw.split('\r\n\r\n');
  const subject = Buffer.from(head.match(/Subject: =\?UTF-8\?B\?(.+)\?=/)[1], 'base64').toString('utf8');
  return { head, subject, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') };
};

test('sale email: number, size, money, customer, and the draft warning', () => {
  const m = saleAlert(order, { PRINT_ORDERS: 'draft' }, { printId: '123456' });
  assert.equal(m.subject, 'SP076 sold: nº 042 (M)');
  assert.match(m.text, /nº 042\/100, size M, paid 192\.00 EUR/);
  assert.match(m.text, /Ana Silva <ana@example\.com>/);
  assert.match(m.text, /Lisboa, PT/);
  assert.match(m.text, /order 123456/);
  assert.match(m.text, /still DRAFTS/);
  assert.match(saleAlert(order, { PRINT_ORDERS: 'live' }, { printId: '1' }).text, /will print and ship/);
});

test('refused email says action is needed and includes Spreadconnect\'s reason', () => {
  const m = saleAlert(order, {}, { error: 'Spreadconnect 422 on POST /orders: {"message":"no payment method"}' });
  assert.match(m.subject, /^ACTION NEEDED: SP076 nº 042 paid, but Spreadconnect refused it$/);
  assert.match(m.text, /no payment method/);
});

test('owner email is valid MIME with reply-to the customer', () => {
  const raw = buildOwnerEmail('notes@sp076.com', 'owner@example.com', { ...saleAlert(order, {}, { printId: '1' }), at: 1796000000 });
  const d = decode(raw);
  assert.match(d.head, /Reply-To: ana@example\.com/);
  assert.equal(d.subject, 'SP076 sold: nº 042 (M)');
  assert.match(d.text, /Order SP076-042-ABCD/);
  assert.ok(raw.split('\r\n').every(l => l.length <= 998));
});

test('a reply-to with line breaks is dropped, not injected', () => {
  const raw = buildOwnerEmail('notes@sp076.com', 'o@example.com', { subject: 's', text: 't', replyTo: 'a@b.com\r\nBcc: x@y.com', id: 'x', at: 1796000000 });
  assert.doesNotMatch(raw, /Reply-To|Bcc/);
});
