/*
 * SP076 shop backend: one Cloudflare Worker.
 *
 *   GET  /api/editions          which numbers are sold or on hold
 *   POST /api/checkout          hold a number and open Stripe Checkout
 *   POST /api/release           give a held number back (customer cancelled)
 *   GET  /api/order             order status for the "thank you" screen
 *   POST /api/stripe/webhook    Stripe says paid / expired -> sell or free the number, send to Gelato
 *   POST /api/gelato/webhook    Gelato says shipped -> store tracking, email the customer
 *   GET  /files/...             signed, expiring links to the print files (for Gelato only)
 *   POST /api/message           a question or feedback from the site -> stored, and emailed to the owner
 */

const HOLD_SECONDS = 32 * 60;          // a number is held this long while its owner is in checkout
const CHECKOUT_SECONDS = 31 * 60;      // Stripe's session ends before the hold does (Stripe minimum is 30 min)
const MAX_HOLDS_PER_VISITOR = 2;
const FILE_LINK_SECONDS = 14 * 24 * 3600;
const SIZES = ['S', 'M', 'L', 'XL'];
// nº 101 is the owner's test hoodie (shown on the site as 00/00). It is not one of the 100: it skips the
// stock table, can be bought again and again, and only works while Gelato orders are drafts.
const TEST_EDITION = 101;
// 1-100, plus city editions whose phone code is past 100 (Athens 210, New York 212). Keep in step with index.html.
const EXTRA_EDITIONS = [210, 212];
const TOTAL_EDITIONS = 100 + EXTRA_EDITIONS.length;
const isEdition = n => Number.isInteger(n) && ((n >= 1 && n <= 100) || EXTRA_EDITIONS.includes(n));
const of100 = n => n <= 100 ? `${pad(n)}/100` : pad(n);
const testOpen = env => (env.GELATO_ORDER_TYPE || 'draft') === 'draft';
const pad = n => String(n).padStart(3, '0');
const now = () => Math.floor(Date.now() / 1000);
// EU members (ISO codes as Stripe uses them; Greece is GR). Shipping inside the EU costs SHIPPING_EU_CENTS.
const EU_COUNTRIES = new Set('AT,BE,BG,HR,CY,CZ,DK,EE,FI,FR,DE,GR,HU,IE,IT,LV,LT,LU,MT,NL,PL,PT,RO,SK,SI,ES,SE'.split(','));
const shipCountries = env => String(env.SHIP_COUNTRIES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
// Shipping in cents to one country, or null if the shop doesn't ship there.
function shippingFor(country, env) {
  const c = String(country || '').toUpperCase();
  if (!shipCountries(env).includes(c)) return null;
  return Number(EU_COUNTRIES.has(c) ? env.SHIPPING_EU_CENTS : env.SHIPPING_WORLD_CENTS);
}
// Prices for the site, so the page never shows a different amount than Stripe charges.
const pricing = env => ({ currency: env.CURRENCY, price: Number(env.PRICE_CENTS),
  shipEU: Number(env.SHIPPING_EU_CENTS), shipWorld: Number(env.SHIPPING_WORLD_CENTS), countries: shipCountries(env) });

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
      else if (route === 'POST /api/gelato/webhook') return await gelatoWebhook(request, url, env);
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
  return json({ total: TOTAL_EDITIONS, sold, held, available: TOTAL_EDITIONS - sold.length - held.length, pricing: pricing(env) }, 200, { 'Cache-Control': 'no-store' });
}

/* ------------------------------------------------------------------ checkout */

async function startCheckout(request, env) {
  const body = await request.json().catch(() => ({}));
  const edition = Number(body.edition), size = String(body.size || '').toUpperCase();
  const isTest = edition === TEST_EDITION && testOpen(env);
  if (!isTest && !isEdition(edition)) return json({ error: `Pick a number from 1 to 100, or ${EXTRA_EDITIONS.join(' or ')}.` }, 400);
  if (!SIZES.includes(size)) return json({ error: 'Pick a size: S, M, L or XL.' }, 400);
  const country = String(body.country || '').toUpperCase();
  if (shippingFor(country, env) == null) return json({ error: 'Pick the country it ships to.' }, 400);
  if (isTest) return json(await createCheckoutSession(env, edition, size, 'test', now(), country));

  const t = now(), ipHash = await sha256(`${env.IP_SALT || 'sp076'}:${request.headers.get('CF-Connecting-IP') || ''}`);
  const mine = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM editions WHERE status = 'reserved' AND reserved_until > ? AND ip_hash = ?`
  ).bind(t, ipHash).first();
  if (mine.n >= MAX_HOLDS_PER_VISITOR) return json({ error: 'You already have numbers on hold. Finish or cancel that checkout first.' }, 429);

  // Hold the number in one atomic step: only succeeds if it is free (or its old hold ran out).
  const hold = crypto.randomUUID();
  const taken = await env.DB.prepare(
    `UPDATE editions SET status = 'reserved', reserved_until = ?, hold_token = ?, session_id = NULL, size = ?, ip_hash = ?
     WHERE id = ? AND (status = 'available' OR (status = 'reserved' AND reserved_until <= ?))`
  ).bind(t + HOLD_SECONDS, hold, size, ipHash, edition, t).run();
  if (taken.meta.changes !== 1) {
    const row = await env.DB.prepare(`SELECT status FROM editions WHERE id = ?`).bind(edition).first();
    return json({ error: row && row.status === 'sold' ? `Nº ${pad(edition)} is sold.` : `Someone is checking out nº ${pad(edition)} right now. Try another number, or check back in half an hour.` }, 409);
  }

  try {
    const out = await createCheckoutSession(env, edition, size, hold, t, country);
    await env.DB.prepare(`UPDATE editions SET session_id = ? WHERE id = ? AND hold_token = ?`).bind(out.sessionId, edition, hold).run();
    return json({ url: out.url, hold, holdUntil: t + HOLD_SECONDS });
  } catch (err) {
    await env.DB.prepare(`UPDATE editions SET status = 'available', reserved_until = NULL, hold_token = NULL WHERE id = ? AND hold_token = ?`).bind(edition, hold).run();
    throw err;
  }
}

async function createCheckoutSession(env, edition, size, hold, t, country) {
    const site = env.SITE_URL, test = edition === TEST_EDITION;
    const session = await stripe(env, 'POST', '/v1/checkout/sessions', {
      mode: 'payment',
      client_reference_id: hold,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: env.CURRENCY,
          unit_amount: Number(env.PRICE_CENTS),
          product_data: test
            ? { name: 'SP076 hoodie nº 00/00 (test piece)', description: `Size ${size}. Owner's test hoodie, sent to Gelato as nº 101.` }
            : { name: `SP076 hoodie nº ${of100(edition)}`, description: `Size ${size}. One of one: this number is never made again.` },
        },
      }],
      // Locked to the country picked on the site, so the shipping price always fits the address.
      shipping_address_collection: { allowed_countries: [country] },
      shipping_options: [{ shipping_rate_data: { type: 'fixed_amount', display_name: 'Tracked shipping', fixed_amount: { amount: shippingFor(country, env), currency: env.CURRENCY } } }],
      phone_number_collection: { enabled: true },   // couriers need a phone number
      metadata: { edition: String(edition), size, hold, country },
      payment_intent_data: { metadata: { edition: String(edition), size } },
      expires_at: t + CHECKOUT_SECONDS,
      success_url: `${site}?order=paid&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${site}?order=cancelled&hold=${hold}&edition=${edition}`,
    });
    return { url: session.url, sessionId: session.id, hold };
}

async function releaseHold(request, env) {
  const { hold } = await request.json().catch(() => ({}));
  if (!hold) return json({ error: 'Missing hold.' }, 400);
  const row = await env.DB.prepare(`SELECT id, session_id FROM editions WHERE hold_token = ? AND status = 'reserved'`).bind(hold).first();
  if (!row) return json({ released: false });
  // Close the Stripe page first so it can't be paid after the number is freed.
  if (row.session_id) {
    try { await stripe(env, 'POST', `/v1/checkout/sessions/${row.session_id}/expire`, {}); }
    catch (err) { const s = await stripe(env, 'GET', `/v1/checkout/sessions/${row.session_id}`).catch(() => null); if (s && s.status === 'complete') return json({ released: false }); }
  }
  await freeHold(env, row.id, hold);
  return json({ released: true, edition: row.id });
}

const freeHold = (env, edition, hold) => env.DB.prepare(
  `UPDATE editions SET status = 'available', reserved_until = NULL, hold_token = NULL, session_id = NULL, size = NULL, ip_hash = NULL
   WHERE id = ? AND hold_token = ? AND status = 'reserved'`
).bind(edition, hold).run();

async function orderStatus(url, env) {
  const id = url.searchParams.get('session_id');
  if (!id) return json({ error: 'Missing session_id.' }, 400);
  const order = await env.DB.prepare(
    `SELECT edition, size, reference, created_at, gelato_status, tracking_url, amount_total, currency FROM orders WHERE id = ?`
  ).bind(id).first();
  if (order) return json({ status: order.tracking_url ? 'shipped' : 'paid', ...order });
  if (/^cs_[A-Za-z0-9_]+$/.test(id)) {            // the test hoodie has no order row: ask Stripe instead
    const s = await stripe(env, 'GET', `/v1/checkout/sessions/${id}`).catch(() => null);
    if (s && s.metadata && Number(s.metadata.edition) === TEST_EDITION && s.payment_status === 'paid') {
      return json({ status: 'paid', edition: TEST_EDITION, size: s.metadata.size, reference: `SP076-101-${id.slice(-4).toUpperCase()}`, created_at: s.created,
        amount_total: s.amount_total, currency: s.currency });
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
      await recordPaidOrder(session, env);
      break;
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed': {
      const { edition, hold } = session.metadata || {};
      if (edition && hold) await freeHold(env, Number(edition), hold);
      break;
    }
  }
  return new Response('ok');
}

async function recordPaidOrder(session, env) {
  const edition = Number(session.metadata.edition), size = session.metadata.size;
  const details = session.customer_details || {};
  const ship = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {};
  const reference = `SP076-${pad(edition)}-${session.id.slice(-4).toUpperCase()}`;

  if (edition === TEST_EDITION) {                 // test hoodie: straight to a Gelato draft, nothing stored
    if (!testOpen(env)) throw new Error('Test hoodie paid while Gelato orders are live; not sent.');
    const g = await createGelatoOrder({
      edition, size, reference, email: details.email || null, name: ship.name || details.name || null, phone: details.phone || null,
      address_json: JSON.stringify(ship.address || details.address || {}), currency: session.currency,
    }, env);
    console.log('Test hoodie Gelato draft', g.id, reference);
    return;
  }

  // Sell the number and store the order together. INSERT OR IGNORE makes a repeated webhook harmless.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO orders (id, edition, size, email, name, phone, address_json, amount_total, currency, created_at, reference)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(session.id, edition, size, details.email || null, ship.name || details.name || null, details.phone || null,
      JSON.stringify(ship.address || details.address || {}), session.amount_total, session.currency, now(), reference),
    env.DB.prepare(`UPDATE editions SET status = 'sold', reserved_until = NULL, hold_token = NULL, ip_hash = NULL WHERE id = ?`).bind(edition),
  ]);

  const order = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(session.id).first();
  if (order.gelato_order_id) return;            // already sent on an earlier delivery of this webhook
  let g;
  try {
    g = await createGelatoOrder(order, env);
    await env.DB.prepare(`UPDATE orders SET gelato_order_id = ?, gelato_status = ?, gelato_error = NULL WHERE id = ?`)
      .bind(g.id, g.fulfillmentStatus || g.status || 'created', session.id).run();
  } catch (err) {
    await env.DB.prepare(`UPDATE orders SET gelato_error = ? WHERE id = ?`).bind(String(err.message).slice(0, 500), session.id).run();
    if (!order.gelato_error) await alertOwner(env, saleAlert(order, env, { error: err.message }));   // first failure only, not every retry
    throw err;   // a 500 makes Stripe deliver the webhook again later, which retries Gelato
  }
  await alertOwner(env, saleAlert(order, env, { gelatoId: g.id, afterRetry: !!order.gelato_error }));
}

// The owner's email for a paid order: a sale, or a sale Gelato refused (which needs action).
function saleAlert(order, env, { gelatoId, error, afterRetry }) {
  const n = pad(order.edition), addr = JSON.parse(order.address_json || '{}');
  const money = order.amount_total == null ? '' : `${(order.amount_total / 100).toFixed(2)} ${String(order.currency || '').toUpperCase()}`;
  const draft = (env.GELATO_ORDER_TYPE || 'draft') === 'draft';
  const lines = [
    `nº ${n}/100, size ${order.size}${money ? `, paid ${money}` : ''}`,
    `Order ${order.reference}`,
    `Customer: ${order.name || '-'} <${order.email || 'no email'}>`,
    `Ships to: ${[addr.city, addr.country].filter(Boolean).join(', ') || '-'}`,
    '',
  ];
  if (error) {
    lines.push('Gelato REFUSED this order, so nothing will be printed yet.', `Gelato said: ${String(error).slice(0, 500)}`, '',
      'Stripe retries automatically for up to 3 days; you get another email when it goes through.',
      'If the problem is on Gelato\'s side (billing, address), fix it there. Otherwise, ask Claude to look at it.');
  } else {
    lines.push(`Sent to Gelato${afterRetry ? ' (after an earlier failure)' : ''}: ${gelatoId}`,
      draft ? 'Gelato orders are still DRAFTS: nothing is printed or charged until go-live.' : 'Gelato will print and ship it.');
  }
  return {
    subject: error ? `ACTION NEEDED: SP076 nº ${n} paid, but Gelato refused it` : `SP076 sold: nº ${n} (${order.size})`,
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

/* ------------------------------------------------------------------ Gelato */

async function createGelatoOrder(order, env) {
  const products = JSON.parse(env.GELATO_PRODUCTS || '{}'), productUid = products[order.size];
  if (!productUid) throw new Error(`No Gelato product UID set for size ${order.size} (GELATO_PRODUCTS).`);
  const addr = JSON.parse(order.address_json || '{}');
  const [firstName, ...rest] = String(order.name || '').trim().split(/\s+/);
  const files = [
    { type: env.GELATO_FRONT_FILE_TYPE || 'default', url: await signedFileUrl(env, `front/SP076-${pad(order.edition)}-front.png`) },
    { type: env.GELATO_BACK_FILE_TYPE || 'back', url: await signedFileUrl(env, `back/SP076-${pad(order.edition)}-back.png`) },
  ];
  const body = {
    orderType: env.GELATO_ORDER_TYPE || 'draft',
    orderReferenceId: order.reference,
    customerReferenceId: order.email || order.reference,
    currency: (order.currency || env.CURRENCY).toUpperCase(),
    items: [{ itemReferenceId: `${order.reference}-1`, productUid, quantity: 1, files }],
    shippingAddress: {
      firstName: firstName || 'Customer', lastName: rest.join(' ') || '-',
      addressLine1: addr.line1 || '', addressLine2: addr.line2 || '',
      city: addr.city || '', postCode: addr.postal_code || '', state: addr.state || '',
      country: addr.country || '', email: order.email || '', phone: order.phone || '',
    },
  };
  if (env.GELATO_SHIPMENT_METHOD) body.shipmentMethodUid = env.GELATO_SHIPMENT_METHOD;
  // Gelato has no field for the print method (support, 30.11.26), so we ask in the order's metadata
  // (max 100 characters per value). Not a customer note: those get printed on the packing insert.
  body.metadata = [
    { key: 'print_method_request', value: 'Please print DTG on front and back. We prefer to wait over DTF.' },
    { key: 'edition', value: `SP076 ${order.edition === TEST_EDITION ? '00/00 (test, 101)' : `${pad(order.edition)}/100`}` },
  ];
  const res = await fetch(env.GELATO_API_URL || 'https://order.gelatoapis.com/v4/orders', {   // override only for local testing
    method: 'POST', headers: { 'X-API-KEY': env.GELATO_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gelato ${res.status}: ${JSON.stringify(out).slice(0, 300)}`);
  return out;
}

async function gelatoWebhook(request, url, env) {
  // Gelato calls https://<worker>/api/gelato/webhook?token=<GELATO_WEBHOOK_TOKEN>
  if (!env.GELATO_WEBHOOK_TOKEN || !timingSafeEqual(url.searchParams.get('token') || '', env.GELATO_WEBHOOK_TOKEN)) {
    return new Response('Forbidden', { status: 403 });
  }
  const e = await request.json().catch(() => ({}));
  const ref = e.orderReferenceId, gid = e.orderId;
  const order = await env.DB.prepare(`SELECT * FROM orders WHERE reference = ? OR gelato_order_id = ?`).bind(ref || '', gid || '').first();
  if (!order) return new Response('unknown order');      // 200 so Gelato doesn't keep retrying
  if (e.fulfillmentStatus) await env.DB.prepare(`UPDATE orders SET gelato_status = ? WHERE id = ?`).bind(e.fulfillmentStatus, order.id).run();
  const trackingUrl = e.trackingUrl || (e.items && e.items[0] && e.items[0].fulfillments && e.items[0].fulfillments[0] && e.items[0].fulfillments[0].trackingUrl);
  const trackingCode = e.trackingCode || (e.items && e.items[0] && e.items[0].fulfillments && e.items[0].fulfillments[0] && e.items[0].fulfillments[0].trackingCode);
  if (trackingUrl || trackingCode) {
    await env.DB.prepare(`UPDATE orders SET tracking_url = ?, tracking_code = ? WHERE id = ?`).bind(trackingUrl || null, trackingCode || null, order.id).run();
    if (!order.shipped_email_at && order.email) {
      const sent = await sendShippedEmail(env, order, trackingUrl, trackingCode);
      if (sent) await env.DB.prepare(`UPDATE orders SET shipped_email_at = ? WHERE id = ?`).bind(now(), order.id).run();
    }
  }
  return new Response('ok');
}

async function sendShippedEmail(env, order, trackingUrl, trackingCode) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return false;
  const n = pad(order.edition);
  const text = [
    `Your SP076 hoodie nº ${n}/100 is on its way.`, '',
    trackingUrl ? `Track it here: ${trackingUrl}` : `Tracking code: ${trackingCode}`, '',
    `Order ${order.reference}`, `This number is yours now. It won't be made again.`,
  ].join('\n');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: order.email, subject: `SP076 nº ${n} has shipped`, text }),
  });
  if (!res.ok) console.error('Resend', res.status, await res.text());
  return res.ok;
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
  if (!/^(front|back)\/SP076-\d{3}-(front|back)\.png$/.test(key) || !exp || exp < now()) return new Response('Link expired', { status: 403 });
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
  const res = await fetch(`https://api.stripe.com${path}`, {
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

export { shippingFor, formEncode, verifyStripeSignature, hmacHex, timingSafeEqual, parseMessage, buildNoteEmail, buildOwnerEmail, saleAlert };
