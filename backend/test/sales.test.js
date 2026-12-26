// The release lock: no checkout before SALES_OPEN, except with the owner's early key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, { salesState, hasEarlyAccess } from '../src/index.js';

const OPEN = '2027-01-01T00:00:00+01:00', at = Date.UTC(2026, 11, 31, 23) / 1000;   // midnight in Amsterdam

test('opens exactly at the moment, not a second before', () => {
  assert.deepEqual(salesState({ SALES_OPEN: OPEN }, at - 1), { open: false, opensAt: at });
  assert.deepEqual(salesState({ SALES_OPEN: OPEN }, at), { open: true, opensAt: at });
});

test('not set is open; "closed" or a typo stays shut', () => {
  assert.equal(salesState({}).open, true);
  assert.deepEqual(salesState({ SALES_OPEN: 'closed' }), { open: false, opensAt: null });
  assert.equal(salesState({ SALES_OPEN: '2027-13-45' }).open, false);
});

test('the early key', async () => {
  const env = { EARLY_ACCESS_KEY: 'right' };
  assert.equal(await hasEarlyAccess('right', env), true);
  for (const k of ['wrong', '', undefined, null, 1, ['right'], { a: 1 }]) assert.equal(await hasEarlyAccess(k, env), false);
  assert.equal(await hasEarlyAccess('', {}), false);
  assert.equal(await hasEarlyAccess('undefined', {}), false);
});

const checkout = (env, body) => worker.fetch(new Request('https://api.test/api/checkout', { method: 'POST', body: JSON.stringify(body) }), env, {});

test('a locked checkout is refused before anything is held or charged', async () => {
  // no DB or Stripe in env: touching either would throw and give a 500
  const env = { SALES_OPEN: 'closed', EARLY_ACCESS_KEY: 'right', PRINT_ORDERS: 'draft' };
  for (const body of [{ items: [{ edition: 42, size: 'M' }], zone: 'eu' }, { edition: 101, size: 'M', zone: 'eu' }, { early: 'wrong' }, null]) {
    const res = await checkout(env, body);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).sales.open, false);
  }
});

test('the early key gets past the lock, but not past the normal checks', async () => {
  const res = await checkout({ SALES_OPEN: 'closed', EARLY_ACCESS_KEY: 'right' }, { early: 'right', items: [] });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /empty/);
});

test('wrangler.toml holds a real date, or a deliberate "closed" or ""', () => {
  const v = /^SALES_OPEN = "(.*)"/m.exec(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'))[1];
  assert.ok(v === '' || v === 'closed' || (/T.*([+-]\d\d:\d\d|Z)$/.test(v) && Number.isFinite(Date.parse(v))), v);
});
