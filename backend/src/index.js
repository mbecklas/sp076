/*
 * SP076 shop backend: one Cloudflare Worker.
 *
 *   GET  /api/editions          which numbers are sold or on hold
 *   POST /api/checkout          hold every number in the visitor's crate and open one Stripe Checkout
 *   POST /api/release           give held numbers back (customer cancelled)
 *   GET  /api/order             order status for the "thank you" screen
 *   POST /api/stripe/webhook    Stripe says paid / expired -> sell or free the number, send to Spreadconnect
 *   POST /api/spreadconnect/webhook  Spreadconnect says shipped / needs action -> store tracking, email
 *   GET  /files/...             signed, expiring links to the print files (for the printer only)
 *   POST /api/message           a question or feedback from the site -> stored, and emailed to the owner
 *
 * Customer emails (thank-you with the unlock code, shipped with tracking) go out through Gmail: src/mail.js.
 */

import { sendMail } from './mail.js';
import { thanksEmail, shippedEmail, unlockCode } from './emails.js';
import { isLive, createOrder, confirmOrder, soldOutSizes, verifySignature, readEvent } from './spreadconnect.js';

const HOLD_SECONDS = 32 * 60;          // a number is held this long while its owner is in checkout
const CHECKOUT_SECONDS = 31 * 60;      // Stripe's session ends before the hold does (Stripe minimum is 30 min)
const MAX_HOLDS_PER_VISITOR = 2;       // open checkouts per visitor (each can hold several numbers)
const MAX_PER_ORDER = 5;               // hoodies in one checkout (keep in step with index.html)
const FILE_LINK_SECONDS = 14 * 24 * 3600;
const SIZES = ['S', 'M', 'L', 'XL'];
// nº 101 is the owner's test hoodie (shown on the site as 00/00). It is not one of the 100: it skips the
// stock table, can be bought again and again, and only works while print orders are drafts (PRINT_ORDERS).
const TEST_EDITION = 101;
// 1-100, plus city editions whose phone code is past 100 (Athens 210, New York 212). Keep in step with index.html.
const EXTRA_EDITIONS = [210, 212];
const TOTAL_EDITIONS = 100 + EXTRA_EDITIONS.length;
const isEdition = n => Number.isInteger(n) && ((n >= 1 && n <= 100) || EXTRA_EDITIONS.includes(n));
const of100 = n => n <= 100 ? `${pad(n)}/100` : pad(n);
const testOpen = env => !isLive(env);
const pad = n => String(n).padStart(3, '0');
const now = () => Math.floor(Date.now() / 1000);
// Two shipping zones: "eu" (EU + UK) and "world" (everything else the shop ships to).
const codes = v => String(v || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
// { cents, countries } for a zone, or null for an unknown zone.
function shippingFor(zone, env) {
  if (zone === 'eu') return { cents: Number(env.SHIPPING_EU_CENTS), countries: codes(env.SHIP_COUNTRIES_EU) };
  if (zone === 'world') {
    const eu = new Set(codes(env.SHIP_COUNTRIES_EU));   // a country is never in both zones
    return { cents: Number(env.SHIPPING_WORLD_CENTS), countries: codes(env.SHIP_COUNTRIES_WORLD).filter(c => !eu.has(c)) };
  }
  return null;
}
// Prices for the site, so the page never shows a different amount than Stripe charges.
const pricing = env => ({ currency: env.CURRENCY, price: Number(env.PRICE_CENTS),
  shipEU: Number(env.SHIPPING_EU_CENTS), shipWorld: Number(env.SHIPPING_WORLD_CENTS) });

// The release lock. SALES_OPEN is when checkout opens, e.g. "2027-01-01T00:00:00+01:00". Not set = open.
// Anything that isn't a date (such as "closed") keeps checkout shut, so a typo can never open the shop early.
function salesState(env, t = now()) {
  const v = String(env.SALES_OPEN || '').trim();
  if (!v) return { open: true, opensAt: null };
  const at = Math.floor(Date.parse(v) / 1000);
  return Number.isFinite(at) ? { open: t >= at, opensAt: at } : { open: false, opensAt: null };
}
// The owner can check out before the opening with the EARLY_ACCESS_KEY secret (for a real test order).
// Hashing both sides first keeps the comparison from leaking the key. No secret set = nobody gets in early.
async function hasEarlyAccess(key, env) {
  if (!env.EARLY_ACCESS_KEY || typeof key !== 'string' || !key) return false;
  return await sha256(key) === await sha256(env.EARLY_ACCESS_KEY);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const route = `${request.method} ${url.pathname.replace(/\/+$/, '')}`;
      let res;
      if (route === 'GET /api/editions') res = await listEditions(env);
      else if (route === 'POST /api/checkout') res = await startCheckout(request, env);
      else if (route === 'POST /api/release') res = await releaseHold(request, env);
      else if (route === 'GET /api/order') res = await orderStatus(url, env);
      else if (route === 'POST /api/message') res = await receiveMessage(request, env, ctx);
      else if (route === 'POST /api/stripe/webhook') return await stripeWebhook(request, env, ctx);
      else if (route === 'POST /api/spreadconnect/webhook') return await spreadconnectWebhook(request, env, ctx);
      else if (request.method === 'GET' && url.pathname.startsWith('/files/')) return await printFile(url, env);
      else res = json({ error: 'Not found' }, 404);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (err) {
      console.error(err.stack || err);
      return json({ error: 'Something went wrong on our side. Please try again.' }, 500, cors);
    }
  },
};

/* ------------------------------------------------------------------ editions */

async function listEditions(env) {
  const t = now();
  const { results } = await env.DB.prepare(
    `SELECT id, status, reserved_until FROM editions WHERE status = 'sold' OR (status = 'reserved' AND reserved_until > ?)`
  ).bind(t).all();
  const sold = results.filter(r => r.status === 'sold').map(r => r.id);
  const held = results.filter(r => r.status === 'reserved').map(r => r.id);
  return json({ total: TOTAL_EDITIONS, sold, held, available: TOTAL_EDITIONS - sold.length - held.length, pricing: pricing(env),
    soldOutSizes: await soldOutSizes(env), sales: { ...salesState(env, t), now: t } }, 200, { 'Cache-Control': 'no-store' });
}

/* ------------------------------------------------------------------ checkout */

// Reads the crate from a checkout request: { items: [{ edition, size }, …], zone }.
// The old one-number form { edition, size, zone } still works. Returns { items } or { error }.
function parseCart(body, env) {
  const raw = Array.isArray(body.items) ? body.items : [{ edition: body.edition, size: body.size }];
  if (!raw.length) return { error: 'Your crate is empty.' };
  if (raw.length > MAX_PER_ORDER) return { error: `Up to ${MAX_PER_ORDER} hoodies per order.` };
  const items = [], seen = new Set();
  for (const it of raw) {
    const edition = Number(it && it.edition), size = String((it && it.size) || '').toUpperCase();
    const isTest = edition === TEST_EDITION && testOpen(env);
    if (!isTest && !isEdition(edition)) return { error: `Pick a number from 1 to 100, or ${EXTRA_EDITIONS.join(' or ')}.` };
    if (!SIZES.includes(size)) return { error: `Pick a size for nº ${pad(edition)}: S, M, L or XL.` };
    if (seen.has(edition)) return { error: `Nº ${pad(edition)} is in your crate twice. Each number exists once.` };
    seen.add(edition); items.push({ edition, size });
  }
  if (seen.has(TEST_EDITION) && items.length > 1) return { error: 'The test piece checks out on its own.' };
  return { items };
}

async function startCheckout(request, env) {
  const body = await request.json().catch(() => ({})) || {};
  const sales = salesState(env);
  if (!sales.open && !(await hasEarlyAccess(body.early, env))) {
    return json({ error: sales.opensAt ? 'The shop isn’t open yet. Your crate stays as it is until then.' : 'Sales start soon. Your crate stays as it is until then.',
      sales: { ...sales, now: now() } }, 403);
  }
  const cart = parseCart(body, env);
  if (cart.error) return json({ error: cart.error }, 400);
  const { items } = cart;
  const zone = String(body.zone || '');
  if (!shippingFor(zone, env)) return json({ error: 'Tick where it ships to: EU + UK, or other.' }, 400);
  // The printer can run out of a size of the blank hoodie; don't take money for one it can't make.
  const out = await soldOutSizes(env), short = items.filter(it => out.includes(it.size));
  if (short.length) {
    return json({ error: `Size ${[...new Set(short.map(it => it.size))].join(' and ')} is sold out at our printer right now. ` +
      `Pick another size for ${short.map(it => `nº ${pad(it.edition)}`).join(', ')}, or try again in a few days.`, soldOutSizes: out }, 409);
  }
  if (items[0].edition === TEST_EDITION) return json(await createCheckoutSession(env, items, 'test', now(), zone));

  const t = now(), ipHash = await sha256(`${env.IP_SALT || 'sp076'}:${request.headers.get('CF-Connecting-IP') || ''}`);
  const mine = await env.DB.prepare(
    `SELECT COUNT(DISTINCT hold_token) AS n FROM editions WHERE status = 'reserved' AND reserved_until > ? AND ip_hash = ?`
  ).bind(t, ipHash).first();
  if (mine.n >= MAX_HOLDS_PER_VISITOR) return json({ error: 'You already have a checkout open. Finish or cancel it first.' }, 429);

  // Hold every number under one token. Each UPDATE only succeeds if that number is free (or its old hold
  // ran out); if any of them is taken, the ones we did get are given straight back.
  const hold = crypto.randomUUID();
  const res = await env.DB.batch(items.map(it => env.DB.prepare(
    `UPDATE editions SET status = 'reserved', reserved_until = ?, hold_token = ?, session_id = NULL, size = ?, ip_hash = ?
     WHERE id = ? AND (status = 'available' OR (status = 'reserved' AND reserved_until <= ?))`
  ).bind(t + HOLD_SECONDS, hold, it.size, ipHash, it.edition, t)));
  const gone = items.filter((it, i) => res[i].meta.changes !== 1).map(it => it.edition);
  if (gone.length) {
    await freeHold(env, hold);
    const { results } = await env.DB.prepare(`SELECT id FROM editions WHERE status = 'sold' AND id IN (${gone.map(() => '?').join(',')})`).bind(...gone).all();
    const sold = results.map(r => r.id);
    const error = gone.length > 1
      ? `These went while you were digging: ${gone.map(n => `nº ${pad(n)}`).join(', ')}. Take them out of your crate to check out.`
      : sold.length ? `Nº ${pad(gone[0])} is sold. Take it out of your crate to check out.`
      : `Someone is checking out nº ${pad(gone[0])} right now. Take it out of your crate, or try again in half an hour.`;
    return json({ error, gone, sold }, 409);
  }

  try {
    const out = await createCheckoutSession(env, items, hold, t, zone);
    await env.DB.prepare(`UPDATE editions SET session_id = ? WHERE hold_token = ?`).bind(out.sessionId, hold).run();
    return json({ url: out.url, hold, holdUntil: t + HOLD_SECONDS });
  } catch (err) {
    await freeHold(env, hold);
    throw err;
  }
}

const itemsMeta = items => items.map(it => `${it.edition}:${it.size}`).join(',');

async function createCheckoutSession(env, items, hold, t, zone) {
    const ship = shippingFor(zone, env);
    const site = env.SITE_URL;
    const session = await stripe(env, 'POST', '/v1/checkout/sessions', {
      mode: 'payment',
      client_reference_id: hold,
      line_items: items.map(({ edition, size }) => ({
        quantity: 1,
        price_data: {
          currency: env.CURRENCY,
          unit_amount: Number(env.PRICE_CENTS),
          product_data: edition === TEST_EDITION
            ? { name: 'SP076 hoodie nº 00/00 (test piece)', description: `Size ${size}. Owner's test hoodie, sent to the printer as nº 101.` }
            : { name: `SP076 hoodie nº ${of100(edition)}`, description: `Size ${size}. One of one: this number is never made again.` },
        },
      })),
      // Only the zone's countries can be picked, so the shipping price always fits the address.
      // Shipping is charged once per order, however many hoodies are in it (they go in one parcel).
      shipping_address_collection: { allowed_countries: ship.countries },
      shipping_options: [{ shipping_rate_data: { type: 'fixed_amount', display_name: 'Shipping', fixed_amount: { amount: ship.cents, currency: env.CURRENCY } } }],
      phone_number_collection: { enabled: true },   // couriers need a phone number
      metadata: { items: itemsMeta(items), hold, zone },
      payment_intent_data: { metadata: { items: itemsMeta(items) } },
      expires_at: t + CHECKOUT_SECONDS,
      success_url: `${site}?order=paid&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${site}?order=cancelled&hold=${hold}`,
    });
    return { url: session.url, sessionId: session.id, hold };
}

// The hoodies in a Stripe session: metadata.items "42:M,7:L", or the older edition + size (one number).
function sessionItems(meta) {
  meta = meta || {};
  if (meta.items) return meta.items.split(',').map(p => p.split(':')).map(([e, s]) => ({ edition: Number(e), size: s }));
  return meta.edition ? [{ edition: Number(meta.edition), size: meta.size }] : [];
}

async function releaseHold(request, env) {
  const { hold } = await request.json().catch(() => ({}));
  if (!hold) return json({ error: 'Missing hold.' }, 400);
  const { results } = await env.DB.prepare(`SELECT id, session_id FROM editions WHERE hold_token = ? AND status = 'reserved'`).bind(hold).all();
  if (!results.length) return json({ released: false });
  // Close the Stripe page first so it can't be paid after the numbers are freed.
  const sid = (results.find(r => r.session_id) || {}).session_id;
  if (sid) {
    try { await stripe(env, 'POST', `/v1/checkout/sessions/${sid}/expire`, {}); }
    catch (err) { const s = await stripe(env, 'GET', `/v1/checkout/sessions/${sid}`).catch(() => null); if (s && s.status === 'complete') return json({ released: false }); }
  }
  await freeHold(env, hold);
  return json({ released: true, editions: results.map(r => r.id) });
}

// Frees every number held under this token (a whole crate is held under one token).
const freeHold = (env, hold) => env.DB.prepare(
  `UPDATE editions SET status = 'available', reserved_until = NULL, hold_token = NULL, session_id = NULL, size = NULL, ip_hash = NULL
   WHERE hold_token = ? AND status = 'reserved'`
).bind(hold).run();

async function orderStatus(url, env) {
  const id = url.searchParams.get('session_id');
  if (!id) return json({ error: 'Missing session_id.' }, 400);
  const { results } = await env.DB.prepare(
    `SELECT edition, size, reference, created_at, gelato_status, tracking_url, amount_total, currency, unlock_code FROM orders
     WHERE session_id = ? OR id = ? ORDER BY rowid`
  ).bind(id, id).all();
  if (results.length) {
    const o = results[0];
    return json({ status: o.tracking_url ? 'shipped' : 'paid', ...o, items: results.map(r => ({ edition: r.edition, size: r.size, code: r.unlock_code })) });
  }
  if (/^cs_[A-Za-z0-9_]+$/.test(id)) {            // the test hoodie has no order row: ask Stripe instead
    const s = await stripe(env, 'GET', `/v1/checkout/sessions/${id}`).catch(() => null);
    const items = s ? sessionItems(s.metadata) : [];
    if (items.length === 1 && items[0].edition === TEST_EDITION && s.payment_status === 'paid') {
      return json({ status: 'paid', edition: TEST_EDITION, size: items[0].size, items, reference: `SP076-101-${id.slice(-4).toUpperCase()}`,
        created_at: s.created, amount_total: s.amount_total, currency: s.currency });
    }
  }
  return json({ status: 'pending' });   // Stripe's webhook hasn't arrived yet; the page asks again
}

/* ------------------------------------------------------------------ Stripe webhook */

async function stripeWebhook(request, env, ctx) {
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return new Response('Bad signature', { status: 400 });
  }
  const event = JSON.parse(raw), session = event.data && event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
      if (session.payment_status !== 'paid') break;          // delayed payment methods finish below
    // falls through
    case 'checkout.session.async_payment_succeeded':
      await recordPaidOrder(session, env, ctx);
      break;
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed': {
      const { hold } = session.metadata || {};
      if (hold) await freeHold(env, hold);
      break;
    }
  }
  return new Response('ok');
}

async function recordPaidOrder(session, env, ctx) {
  const items = sessionItems(session.metadata);
  if (!items.length) throw new Error(`Paid session ${session.id} has no hoodies in its metadata.`);
  const details = session.customer_details || {};
  const ship = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {};
  const reference = `SP076-${pad(items[0].edition)}-${session.id.slice(-4).toUpperCase()}`;
  const who = { email: details.email || null, name: ship.name || details.name || null, phone: details.phone || null,
    address_json: JSON.stringify(ship.address || details.address || {}) };

  if (items[0].edition === TEST_EDITION) {        // test hoodie: straight to a Spreadconnect draft, nothing stored
    if (!testOpen(env)) throw new Error('Test hoodie paid while print orders are live; not sent.');
    const id = await createOrder([{ ...items[0], reference, ...who, amount_total: session.amount_total, currency: session.currency }],
      env, key => signedFileUrl(env, key));
    console.log('Test hoodie Spreadconnect draft', id, reference);
    // The owner gets the sale email too (marked TEST), so the Spreadconnect id is at hand: test orders aren't stored.
    const alert = saleAlert([{ ...items[0], reference, ...who, amount_total: session.amount_total, currency: session.currency }], env, { printId: id });
    later(ctx, alertOwner(env, { ...alert, subject: `TEST ${alert.subject}` }));
    // the owner sees the real customer email; the code is a sample and is not stored
    const sample = [{ ...items[0], reference, ...who, amount_total: session.amount_total, currency: session.currency, unlock_code: unlockCode(items[0].edition) }];
    later(ctx, sendMail(env, { to: who.email, ...thanksEmail(sample, env) }));
    return;
  }

  // Sell the numbers and store one row per hoodie, all in one batch. The rows share session_id and reference;
  // the first row's id is the session id (as before the crate), the others add their number.
  // INSERT OR IGNORE makes a repeated webhook harmless.
  await env.DB.batch(items.flatMap((it, i) => [
    env.DB.prepare(
      `INSERT OR IGNORE INTO orders (id, session_id, edition, size, email, name, phone, address_json, amount_total, currency, created_at, reference, unlock_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(i ? `${session.id}:${it.edition}` : session.id, session.id, it.edition, it.size, who.email, who.name, who.phone, who.address_json,
      session.amount_total, session.currency, now(), reference, unlockCode(it.edition)),
    env.DB.prepare(`UPDATE editions SET status = 'sold', reserved_until = NULL, hold_token = NULL, ip_hash = NULL WHERE id = ?`).bind(it.edition),
  ]));

  const { results: rows } = await env.DB.prepare(`SELECT * FROM orders WHERE session_id = ? ORDER BY rowid`).bind(session.id).all();
  if (!rows.length) throw new Error(`Paid session ${session.id} stored no order rows (numbers already sold to another order?).`);
  later(ctx, sendThanks(env, session.id, rows));  // once per order, whatever the printer says
  // The gelato_* columns now hold the Spreadconnect order (names kept to avoid a migration):
  // gelato_order_id = Spreadconnect id, gelato_status = NEW / CONFIRMED / PROCESSED / SENT / CANCELLED / NEEDS_ACTION.
  const first = rows[0];
  if (first.gelato_order_id && (!isLive(env) || first.gelato_status !== 'NEW')) return;   // done on an earlier delivery
  let id = first.gelato_order_id;
  try {
    if (!id) {                                    // one Spreadconnect order and one parcel for the whole crate
      id = await createOrder(rows, env, key => signedFileUrl(env, key));
      await env.DB.prepare(`UPDATE orders SET gelato_order_id = ?, gelato_status = 'NEW', gelato_error = NULL WHERE session_id = ?`)
        .bind(id, session.id).run();
    }
    if (isLive(env)) {                            // pick shipping and confirm, so it gets printed
      await confirmOrder(id, env);
      await env.DB.prepare(`UPDATE orders SET gelato_status = 'CONFIRMED', gelato_error = NULL WHERE session_id = ?`).bind(session.id).run();
    }
  } catch (err) {
    await env.DB.prepare(`UPDATE orders SET gelato_error = ? WHERE session_id = ?`).bind(String(err.message).slice(0, 500), session.id).run();
    if (!first.gelato_error) await alertOwner(env, saleAlert(rows, env, { error: err.message, printId: id }));   // first failure only
    throw err;   // a 500 makes Stripe deliver the webhook again later, which retries the printer
  }
  await alertOwner(env, saleAlert(rows, env, { printId: id, afterRetry: !!first.gelato_error }));
}

// Runs work after the response when the runtime allows it (tests call without ctx).
const later = (ctx, promise) => ctx && ctx.waitUntil ? ctx.waitUntil(promise) : promise;

// The thank-you email with the design and unlock code. Claims the order first, so a repeated
// webhook never sends it twice; if Gmail fails, the claim is undone and the owner is told.
async function sendThanks(env, sessionId, rows) {
  const claim = await env.DB.prepare(`UPDATE orders SET thanks_email_at = ? WHERE session_id = ? AND thanks_email_at IS NULL`)
    .bind(now(), sessionId).run();
  if (!claim.meta || !claim.meta.changes) return false;
  const ok = await sendMail(env, { to: rows[0].email, ...thanksEmail(rows, env) });
  if (!ok) {
    await env.DB.prepare(`UPDATE orders SET thanks_email_at = NULL WHERE session_id = ?`).bind(sessionId).run();
    await alertOwner(env, { subject: `Thank-you email NOT sent: ${rows[0].reference}`, id: `thanks-${rows[0].reference}`,
      text: [`The customer did not get the thank-you email with the unlock code${rows.length > 1 ? 's' : ''}.`,
        `Customer: ${rows[0].name || '-'} <${rows[0].email || 'no email'}>`,
        ...rows.map(r => `nº ${of100(r.edition)}: code ${r.unlock_code}`), '',
        'Check GMAIL_APP_PASSWORD (Google may have blocked the login), or send the code by hand.'].join('\n'),
      replyTo: rows[0].email || null });
  }
  return ok;
}

// The owner's email for a paid order: a sale, or a sale Spreadconnect refused (which needs action).
// rows: the order's hoodies (one row each), or a single row.
function saleAlert(rows, env, { printId, error, afterRetry }) {
  rows = [].concat(rows);
  const order = rows[0], addr = JSON.parse(order.address_json || '{}');
  const n = rows.map(r => pad(r.edition)).join(', ');
  const money = order.amount_total == null ? '' : `${(order.amount_total / 100).toFixed(2)} ${String(order.currency || '').toUpperCase()}`;
  const draft = !isLive(env);
  const lines = [
    ...rows.map((r, i) => `nº ${of100(r.edition)}, size ${r.size}${money && !i && rows.length === 1 ? `, paid ${money}` : ''}`),
    ...(money && rows.length > 1 ? [`Paid ${money} for ${rows.length} hoodies`] : []),
    `Order ${order.reference}`,
    `Customer: ${order.name || '-'} <${order.email || 'no email'}>`,
    `Ships to: ${[addr.city, addr.country].filter(Boolean).join(', ') || '-'}`,
    '',
  ];
  if (error) {
    lines.push('Spreadconnect REFUSED this order, so nothing will be printed yet.', `Spreadconnect said: ${String(error).slice(0, 500)}`,
      ...(printId ? [`(The order exists in Spreadconnect as ${printId}, but was not confirmed.)`] : []), '',
      'Stripe retries automatically for up to 3 days; you get another email when it goes through.',
      'If the problem is on Spreadconnect\'s side (payment method, address, stock), fix it there. Otherwise, ask Claude to look at it.');
  } else {
    lines.push(`Sent to Spreadconnect${afterRetry ? ' (after an earlier failure)' : ''}: order ${printId}`,
      draft ? 'Print orders are still DRAFTS (state NEW): nothing is printed or charged until go-live.' : 'Spreadconnect will print and ship it.');
  }
  return {
    subject: error ? `ACTION NEEDED: SP076 nº ${n} paid, but Spreadconnect refused it`
      : `SP076 sold: ${rows.map(r => `nº ${pad(r.edition)} (${r.size})`).join(', ')}`,
    text: lines.join('\n'), replyTo: order.email || null, id: `sale-${order.reference}${error ? '-err' : ''}`,
  };
}

// Emails the owner. Never throws: a failed alert must not undo or block an order.
async function alertOwner(env, mail) {
  try {
    if (!env.NOTIFY || !env.NOTIFY_TO || !env.NOTIFY_FROM) return false;
    const { EmailMessage } = await import('cloudflare:email');
    await env.NOTIFY.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_TO, buildOwnerEmail(env.NOTIFY_FROM, env.NOTIFY_TO, mail)));
    return true;
  } catch (err) {
    console.error('owner alert failed', err.stack || err);
    return false;
  }
}

/* ------------------------------------------------------------------ Spreadconnect webhook */

// Spreadconnect calls https://api.sp076.com/api/spreadconnect/webhook for the subscribed events
// (scripts/spreadconnect-subscribe.mjs). It wants a 202 with "[accepted]" within 8 seconds, or it sends again.
const accepted = () => new Response('[accepted]', { status: 202 });

async function spreadconnectWebhook(request, env, ctx) {
  const raw = await request.text();
  if (!(await verifySignature(raw, request.headers.get('X-SPRD-SIGNATURE'), env.SPREADCONNECT_WEBHOOK_SECRET))) {
    return new Response('Bad signature', { status: 401 });
  }
  let e;
  try { e = JSON.parse(raw); } catch { return accepted(); }
  const ev = readEvent(e);
  // A crate of several hoodies is several rows sharing one reference and one Spreadconnect order.
  const { results: rows } = await env.DB.prepare(`SELECT * FROM orders WHERE reference = ? OR gelato_order_id = ? ORDER BY rowid`)
    .bind(ev.ref || '', ev.orderId || '').all();
  const order = rows[0];
  if (!order) { console.log('Spreadconnect event for an unknown order', ev.type, ev.ref, ev.orderId); return accepted(); }
  const ids = rows.map(r => r.id), inIds = `id IN (${ids.map(() => '?').join(',')})`;
  const setStatus = st => env.DB.prepare(`UPDATE orders SET gelato_status = ? WHERE ${inIds}`).bind(st, ...ids).run();

  if (ev.type === 'Shipment.sent') {
    await setStatus('SENT');
    const { url: trackingUrl, code: trackingCode } = ev.tracking;
    await env.DB.prepare(`UPDATE orders SET tracking_url = ?, tracking_code = ? WHERE ${inIds}`).bind(trackingUrl, trackingCode, ...ids).run();
    if (!order.shipped_email_at && order.email) {
      const sent = await sendShippedEmail(env, rows, trackingUrl, trackingCode);
      if (sent) await env.DB.prepare(`UPDATE orders SET shipped_email_at = ? WHERE ${inIds}`).bind(now(), ...ids).run();
    }
  } else if (ev.type === 'Order.processed') {
    if (order.gelato_status !== 'SENT') await setStatus('PROCESSED');
  } else if (ev.type === 'Order.cancelled' || ev.type === 'Order.needs-action') {
    const cancelled = ev.type === 'Order.cancelled';
    await setStatus(cancelled ? 'CANCELLED' : 'NEEDS_ACTION');
    later(ctx, alertOwner(env, {
      subject: `ACTION NEEDED: Spreadconnect ${cancelled ? 'cancelled' : 'needs you for'} ${order.reference}`,
      id: `sc-${cancelled ? 'cancel' : 'action'}-${order.reference}`,
      text: [
        cancelled ? 'Spreadconnect cancelled this paid order. Nothing will be printed or shipped.'
          : 'Spreadconnect stopped this order until something is fixed.',
        ...(ev.reason ? [`Reason: ${ev.reason}`] : []), '',
        ...rows.map(r => `nº ${of100(r.edition)}, size ${r.size}`),
        `Order ${order.reference} (Spreadconnect ${order.gelato_order_id || ev.orderId || '?'})`,
        `Customer: ${order.name || '-'} <${order.email || 'no email'}>`, '',
        cancelled ? 'Refund the customer in Stripe, or place the order again.' : 'Log in to Spreadconnect and look at the order.',
      ].join('\n'),
      replyTo: order.email || null,
    }));
  }
  return accepted();
}

async function sendShippedEmail(env, rows, trackingUrl, trackingCode) {
  return sendMail(env, { to: rows[0].email, ...shippedEmail(rows, env, { trackingUrl, trackingCode }) });
}

/* ------------------------------------------------------------------ messages */

const MESSAGE_KINDS = ['question', 'feedback', 'order'];
const MESSAGES_PER_VISITOR_PER_HOUR = 5;
const MESSAGES_PER_DAY = 200;   // overall cap, so a flood can't fill the inbox
const EMAIL_RE = /^[^\s@<>(),;:"\\]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

// Checks a note from the site's form. Returns { error } or { note } with cleaned fields.
function parseMessage(body) {
  if (!body || typeof body !== 'object') return { error: 'Write something first.' };
  if (body.website) return { spam: true };                       // hidden field only bots fill in
  const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
  const text = clean(body.message, 4000);
  const name = clean(body.name, 100).replace(/[\r\n]+/g, ' ');
  const email = clean(body.email, 254);
  const kind = MESSAGE_KINDS.includes(body.kind) ? body.kind : 'question';
  const ed = Number(body.edition);
  const edition = Number.isInteger(ed) && ed >= 0 && ed <= TEST_EDITION ? ed : null;
  if (text.length < 3) return { error: 'Write a little more first.' };
  if (String(body.message ?? '').length > 4000) return { error: 'That’s a long one. Keep it under 4000 characters.' };
  if (email && !EMAIL_RE.test(email)) return { error: 'That email address doesn’t look right.' };
  return { note: { kind, name: name || null, email: email || null, edition, text } };
}

async function receiveMessage(request, env, ctx) {
  const parsed = parseMessage(await request.json().catch(() => null));
  if (parsed.spam) return json({ ok: true });                    // look normal to bots, store nothing
  if (parsed.error) return json({ error: parsed.error }, 400);
  const { note } = parsed, t = now();
  const ipHash = await sha256(`${env.IP_SALT || 'sp076'}:${request.headers.get('CF-Connecting-IP') || ''}`);
  const counts = await env.DB.prepare(
    `SELECT SUM(ip_hash = ? AND created_at > ?) AS mine, COUNT(*) AS day FROM messages WHERE created_at > ?`
  ).bind(ipHash, t - 3600, t - 86400).first();
  if ((counts.mine || 0) >= MESSAGES_PER_VISITOR_PER_HOUR) return json({ error: 'You’ve sent a few already. Give it an hour and try again.' }, 429);
  if ((counts.day || 0) >= MESSAGES_PER_DAY) return json({ error: 'Our inbox is full for today. Try again tomorrow.' }, 429);

  const row = await env.DB.prepare(
    `INSERT INTO messages (created_at, kind, name, email, edition, body, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(t, note.kind, note.name, note.email, note.edition, note.text, ipHash).first();
  ctx.waitUntil(notifyOwner(env, { ...note, id: row.id, at: t }).then(async ok => {
    if (ok) await env.DB.prepare(`UPDATE messages SET emailed = 1 WHERE id = ?`).bind(row.id).run();
  }).catch(err => console.error('message email', err.stack || err)));
  return json({ ok: true });
}

// Emails a note to the owner through Cloudflare Email Routing (send_email binding NOTIFY).
// NOTIFY_TO (secret) is the owner's verified address; NOTIFY_FROM is an address on the shop's domain.
// Without them the note is only stored in D1.
async function notifyOwner(env, note) {
  return alertOwner(env, noteMail(note));
}

// Subject and text of the owner's email for a note. Reply-To is the sender, so "reply" answers them.
function noteMail(note) {
  const ed = note.edition == null ? '' : (note.edition === TEST_EDITION || note.edition === 0) ? ' about nº 00/00' : ` about nº ${pad(note.edition)}`;
  return {
    subject: `SP076 ${note.kind}${ed}${note.name ? ` from ${note.name}` : ''}`,
    text: [
      note.text, '', '—',
      `From: ${note.name || 'no name'}${note.email ? ` <${note.email}>` : ' (no email given, so no way to reply)'}`,
      `Kind: ${note.kind}${ed ? `, looking at${ed.replace(' about', '')}` : ''}`,
      `Sent: ${new Date(note.at * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC, message #${note.id}`,
    ].join('\n'),
    replyTo: note.email, id: `note-${note.id}`, at: note.at,
  };
}

function buildNoteEmail(from, to, note) {
  return buildOwnerEmail(from, to, noteMail(note));
}

// A plain-text MIME email to the owner. Reply-To is only used if it is a clean address.
function buildOwnerEmail(from, to, { subject, text, replyTo, id, at = now() }) {
  const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const reply = replyTo && EMAIL_RE.test(replyTo) ? replyTo : null;
  const lines = [
    `From: SP076 site <${from}>`,
    `To: ${to}`,
    ...(reply ? [`Reply-To: ${reply}`] : []),
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date(at * 1000).toUTCString()}`,
    `Message-ID: <sp076-${String(id).replace(/[^A-Za-z0-9-]/g, '')}-${at}@${from.split('@')[1]}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(String(text).replace(/\r?\n/g, '\r\n')).replace(/.{76}/g, '$&\r\n'),
  ];
  return lines.join('\r\n');
}

/* ------------------------------------------------------------------ print files */

// Links look like /files/back/SP076-042-back.png?exp=1767225600&sig=…  and only work until exp.
async function signedFileUrl(env, key) {
  const exp = now() + FILE_LINK_SECONDS;
  const sig = await hmacHex(env.FILE_SIGNING_SECRET, `${key}:${exp}`);
  return `${env.WORKER_URL.replace(/\/+$/, '')}/files/${key}?exp=${exp}&sig=${sig}`;
}

async function printFile(url, env) {
  if (!env.FILE_SIGNING_SECRET) return new Response('Print files are not set up yet', { status: 503 });
  const key = decodeURIComponent(url.pathname.slice('/files/'.length));
  const exp = Number(url.searchParams.get('exp')), sig = url.searchParams.get('sig') || '';
  if (!/^(spreadconnect\/)?(front|back)\/SP076-\d{3}-(front|back)\.png$/.test(key) || !exp || exp < now()) return new Response('Link expired', { status: 403 });
  if (!timingSafeEqual(sig, await hmacHex(env.FILE_SIGNING_SECRET, `${key}:${exp}`))) return new Response('Forbidden', { status: 403 });
  // Files ship with the Worker as private assets; an R2 bucket bound as PRINTS is used instead if present.
  let body;
  if (env.PRINTS) { const obj = await env.PRINTS.get(key); body = obj && obj.body; }
  else { const r = await env.ASSETS.fetch(new Request(new URL(`/${key}`, url))); body = r.ok ? r.body : null; }
  if (!body) return new Response('Not found', { status: 404 });
  return new Response(body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' } });
}

/* ------------------------------------------------------------------ helpers */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
}

// Stripe's API takes form-encoded bodies with bracketed keys: line_items[0][price_data][currency]=eur
function formEncode(obj, prefix, out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out); else out.append(key, String(v));
  }
  return out;
}

async function stripe(env, method, path, params) {
  const res = await fetch(`${env.STRIPE_API_URL || 'https://api.stripe.com'}${path}`, {   // override only for local testing
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : formEncode(params || {}),
  });
  const out = await res.json();
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${out.error && out.error.message}`);
  return out;
}

async function verifyStripeSignature(payload, header, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=')).map(([k, ...v]) => [k, v.join('=')]));
  const t = Number(parts.t);
  if (!t || Math.abs(now() - t) > 300) return false;              // reject old or replayed events
  const expected = await hmacHex(secret, `${t}.${payload}`);
  return header.split(',').some(p => p.startsWith('v1=') && timingSafeEqual(p.slice(3), expected));
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export { salesState, hasEarlyAccess, parseCart, sessionItems, shippingFor, formEncode, verifyStripeSignature, hmacHex, timingSafeEqual, parseMessage, buildNoteEmail, buildOwnerEmail, saleAlert };
