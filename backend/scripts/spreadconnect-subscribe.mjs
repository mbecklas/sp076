// Registers (or lists) the Spreadconnect webhooks for the shop.
//   node scripts/spreadconnect-subscribe.mjs          list current subscriptions
//   node scripts/spreadconnect-subscribe.mjs --apply  subscribe the four order events to the live Worker
// Reads SPREADCONNECT_API_KEY and SPREADCONNECT_WEBHOOK_SECRET from .dev.vars (the secret must be the same
// one stored with `npx wrangler secret put SPREADCONNECT_WEBHOOK_SECRET`). Prints no keys.
import { readFileSync } from 'node:fs';

const vars = Object.fromEntries(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
  .split(/\r?\n/).filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const KEY = vars.SPREADCONNECT_API_KEY, SECRET = vars.SPREADCONNECT_WEBHOOK_SECRET;
const API = vars.SPREADCONNECT_API_URL || 'https://api.spreadconnect.app';
const HOOK = process.env.HOOK_URL || 'https://api.sp076.com/api/spreadconnect/webhook';
const EVENTS = ['Shipment.sent', 'Order.cancelled', 'Order.processed', 'Order.needs-action'];
if (!KEY) { console.error('Put SPREADCONNECT_API_KEY in backend/.dev.vars first.'); process.exit(1); }

const call = async (method, path, body) => {
  const res = await fetch(API + path, { method, body: body && JSON.stringify(body),
    headers: { 'X-SPOD-ACCESS-TOKEN': KEY, 'User-Agent': 'Spreadconnect_API_flow', 'Content-Type': 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  try { return text ? JSON.parse(text) : null; } catch { return text; }
};

const subs = (await call('GET', '/subscriptions')) || [];
console.log('Current subscriptions:');
for (const s of subs) console.log(`  ${s.id}  ${s.eventType}  ${s.url}  ${s.secret ? '(signed)' : '(NOT signed)'}`);
if (!process.argv.includes('--apply')) process.exit(0);
if (!SECRET) { console.error('Put SPREADCONNECT_WEBHOOK_SECRET in backend/.dev.vars first.'); process.exit(1); }

for (const eventType of EVENTS) {
  if (subs.some(s => s.eventType === eventType && s.url === HOOK)) { console.log(`  ${eventType}: already there`); continue; }
  await call('POST', '/subscriptions', { eventType, url: HOOK, secret: SECRET });
  console.log(`  ${eventType}: subscribed`);
}
