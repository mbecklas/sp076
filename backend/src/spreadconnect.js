/*
 * Spreadconnect (print on demand, api.spreadconnect.app): one order per checkout, the stock check
 * for sizes, and checking the signature on its webhooks. Docs: https://api.spreadconnect.app/docs/
 *
 * Every hoodie is a "one-time item": product type 20 (Men's Premium Hoodie), black, with that number's
 * front and back files placed in mm from the top-left of each print area. No pre-made products needed.
 *
 * Spreadconnect trims a design's transparent margins and stretches the rest into the given box, so every
 * file is cropped tight to its drawing and has its own box: prints/spreadconnect/positions.json,
 * { front: { "42": { offsetX, offsetY, width, height }, … }, back: { … } }, written by the crop script.
 */

const pad = n => String(n).padStart(3, '0');
const base = env => (env.SPREADCONNECT_API_URL || 'https://api.spreadconnect.app').replace(/\/+$/, '');   // override only for local testing

// "draft": orders wait in Spreadconnect as NEW and are never printed. "live": they are confirmed and printed.
export const isLive = env => env.PRINT_ORDERS === 'live';

// The print files for one number, as paths inside ../prints (served to Spreadconnect through signed links).
export const printFiles = edition => ({
  front: `spreadconnect/front/SP076-${pad(edition)}-front.png`,
  back: `spreadconnect/back/SP076-${pad(edition)}-back.png`,
});
export const POSITIONS_FILE = 'spreadconnect/positions.json';
// mm. Spreadconnect's limit for direct-to-garment is 350 x 450, but its own rounding pushes a box of exactly
// 350 just past it (422 on nº 003, 10.12.26), so we keep half a millimetre of margin.
const DD_MAX = { width: 349.5, height: 449.5 };

// Reads positions.json from the Worker's private assets (it ships with ../prints on every deploy).
export async function loadPositions(env) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local/${POSITIONS_FILE}`));
  if (!res.ok) throw new Error(`${POSITIONS_FILE} is missing from the deployed print files (${res.status}).`);
  return res.json();
}

// The box for one number and side. Throws if it is missing or wrong, so nothing is printed in the wrong place.
export function positionFor(positions, edition, side) {
  const p = positions && positions[side] && positions[side][String(edition)];
  if (!p) throw new Error(`No ${side} print position for nº ${pad(edition)} in ${POSITIONS_FILE}.`);
  const box = { offsetX: Number(p.offsetX), offsetY: Number(p.offsetY), width: Number(p.width), height: Number(p.height) };
  if (!Object.values(box).every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
    throw new Error(`Bad ${side} print position for nº ${pad(edition)}: ${JSON.stringify(p)}.`);
  }
  if (box.width > DD_MAX.width || box.height > DD_MAX.height) {
    throw new Error(`The ${side} print for nº ${pad(edition)} is ${box.width} x ${box.height} mm, over the ${DD_MAX.width} x ${DD_MAX.height} mm limit.`);
  }
  return box;
}

async function call(env, method, path, body) {
  if (!env.SPREADCONNECT_API_KEY) throw new Error('SPREADCONNECT_API_KEY is not set.');
  const res = await fetch(base(env) + path, {
    method,
    headers: { 'X-SPOD-ACCESS-TOKEN': env.SPREADCONNECT_API_KEY, 'User-Agent': 'Spreadconnect_API_flow',
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let out = text;
  try { out = text ? JSON.parse(text) : null; } catch { /* plain text answer */ }
  if (!res.ok) {
    const wait = res.headers.get('X-RateLimit-Retry-After-Seconds');
    throw new Error(`Spreadconnect ${res.status} on ${method} ${path}${wait ? ` (rate limit, retry in ${wait}s)` : ''}: ${
      (typeof out === 'string' ? out : JSON.stringify(out) || '').slice(0, 300)}`);
  }
  return out;
}

// The POST /orders body for a checkout. rows: its hoodies (one row each, same address, reference and total).
// urls: { [edition]: { front, back } } signed links to the print files; positions: see positionFor.
export function orderBody(rows, env, urls, positions) {
  const order = rows[0];
  const addr = JSON.parse(order.address_json || '{}');
  const sizes = JSON.parse(env.SPREADCONNECT_SIZES || '{}');
  const currency = String(order.currency || env.CURRENCY || 'eur').toUpperCase();
  const priceCents = Number(env.PRICE_CENTS);
  // What the customer paid for shipping: the order total minus the hoodies (shipping is charged once).
  const shipCents = order.amount_total == null ? 0 : Math.max(0, order.amount_total - priceCents * rows.length);
  const [firstName, ...rest] = String(order.name || '').trim().split(/\s+/);
  return {
    externalOrderReference: order.reference,
    externalOrderName: `SP076 ${rows.map(r => `nº ${pad(r.edition)}`).join(', ')}`.slice(0, 100),
    state: 'NEW',                       // confirmed separately, and only when PRINT_ORDERS is "live"
    email: order.email || '',
    phone: order.phone || '',           // required; Stripe Checkout asks for it
    orderItems: [],                     // required even when empty (400 "must not be null" without it)
    oneTimeItems: rows.map(r => {
      const sizeId = Number(sizes[r.size]);
      if (!sizeId) throw new Error(`No Spreadconnect size id for ${r.size} (SPREADCONNECT_SIZES).`);
      if (!urls[r.edition]) throw new Error(`No print file links for nº ${pad(r.edition)}.`);
      return {
        externalOrderItemReference: `${order.reference}-${pad(r.edition)}`,
        productTypeId: Number(env.SPREADCONNECT_PRODUCT_TYPE),
        printType: 'DD',                // direct to garment
        quantityItems: [{ quantity: 1, sizeId, appearanceId: Number(env.SPREADCONNECT_APPEARANCE) }],
        configurations: [
          { image: { url: urls[r.edition].front }, view: 'FRONT', position: positionFor(positions, r.edition, 'front') },
          { image: { url: urls[r.edition].back }, view: 'BACK', position: positionFor(positions, r.edition, 'back') },
        ],
        customerPricePerItem: { amount: priceCents / 100, currency },
      };
    }),
    shipping: {
      address: {
        firstName: firstName || 'Customer', lastName: rest.join(' ') || '-',
        street: addr.line1 || '', streetAnnex: addr.line2 || '',
        city: addr.city || '', zipCode: addr.postal_code || '', state: addr.state || '', country: addr.country || '',
      },
      preferredType: 'STANDARD',
      customerPrice: { amount: shipCents / 100, currency },
    },
  };
}

// Creates the order (state NEW). Returns Spreadconnect's id as a string.
export async function createOrder(rows, env, sign) {
  const positions = await loadPositions(env);
  const urls = {};
  for (const r of rows) {
    const f = printFiles(r.edition);
    urls[r.edition] = { front: await sign(f.front), back: await sign(f.back) };
  }
  const out = await call(env, 'POST', '/orders', orderBody(rows, env, urls, positions));
  if (!out || out.id == null) throw new Error(`Spreadconnect gave no order id: ${JSON.stringify(out).slice(0, 200)}`);
  return String(out.id);
}

// Picks the shipping type: SPREADCONNECT_SHIPPING_TYPE if set and offered, otherwise the cheapest.
export function pickShippingType(types, wanted) {
  if (!Array.isArray(types) || !types.length) return null;
  if (wanted) { const t = types.find(x => String(x.id) === String(wanted)); if (t) return t; }
  return [...types].sort((a, b) => Number((a.price || {}).amount ?? Infinity) - Number((b.price || {}).amount ?? Infinity))[0];
}

// Sets the shipping type and confirms the order, so Spreadconnect prints it. Live mode only.
export async function confirmOrder(id, env) {
  const types = await call(env, 'GET', `/orders/${encodeURIComponent(id)}/shippingTypes`);
  const t = pickShippingType(types, env.SPREADCONNECT_SHIPPING_TYPE);
  if (!t) throw new Error(`Spreadconnect offers no shipping type for order ${id}.`);
  await call(env, 'POST', `/orders/${encodeURIComponent(id)}/shippingType`, { id: String(t.id) });
  await call(env, 'POST', `/orders/${encodeURIComponent(id)}/confirm`);
  return t;
}

// Sizes that are out of stock for our hoodie and colour, e.g. ['S']. Cached for 10 minutes, because
// Spreadconnect allows 60 calls a minute. If the stock can't be read, nothing is blocked.
export async function soldOutSizes(env) {
  if (!env.SPREADCONNECT_API_KEY) return [];
  const type = Number(env.SPREADCONNECT_PRODUCT_TYPE), colour = String(env.SPREADCONNECT_APPEARANCE);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(`https://stock.sp076.internal/${type}/${colour}`);
  try {
    let data;
    const hit = cache && await cache.match(key);
    if (hit) data = await hit.json();
    else {
      data = await call(env, 'GET', `/stock/productType/${type}`);
      if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'Cache-Control': 'max-age=600' } }));
    }
    return soldOutFrom(data, env);
  } catch (err) {
    console.error('stock check failed', err.message);
    return [];
  }
}

export function soldOutFrom(data, env) {
  const sizes = JSON.parse(env.SPREADCONNECT_SIZES || '{}'), colour = String(env.SPREADCONNECT_APPEARANCE);
  const variants = (data && data.variants) || [];
  return Object.entries(sizes).filter(([, sizeId]) => {
    const v = variants.find(x => String(x.appearanceId) === colour && String(x.sizeId) === String(sizeId));
    return v && Number(v.stock) <= 0;      // a size missing from the list is not blocked
  }).map(([size]) => size);
}

// Webhooks carry X-SPRD-SIGNATURE: Base64 of an HMAC-SHA256 over the raw body, keyed with the
// secret given when the subscription was created.
export async function verifySignature(raw, header, secret) {
  if (!header || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const expected = btoa(String.fromCharCode(...sig));
  const given = String(header).trim();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// What a webhook event says, in one shape: { type, ref, orderId, tracking: { url, code }, reason }.
export function readEvent(e) {
  const d = (e && e.data) || {};
  const o = d.order || {}, s = d.shipment || {};
  const t = (Array.isArray(s.tracking) && s.tracking.find(x => x && (x.url || x.code))) || {};
  return {
    type: e && e.eventType,
    ref: s.externalOrderReference || o.externalOrderReference || null,
    orderId: s.orderId != null ? String(s.orderId) : o.id != null ? String(o.id) : null,
    tracking: { url: t.url || null, code: t.code || null },
    reason: d.errorReason || null,
  };
}
