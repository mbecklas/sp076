/*
 * What the customer receives: the thank-you email (with their design and unlock code) and the
 * shipping email. Plain lowercase SP076 voice, black and white like the site.
 * Each builder takes the order's rows (one per hoodie) and returns { subject, text, html }.
 */

const pad = n => String(n).padStart(3, '0');
const of100 = n => n <= 100 ? `${pad(n)}/100` : pad(n);
const label = n => n === 101 ? '00/00' : of100(n);           // nº 101 is the owner's test hoodie
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const site = env => String(env.SITE_URL || 'https://sp076.com/').replace(/\/*$/, '/');
const money = (cents, cur) => cents == null ? '' : `${(cents / 100).toFixed(2)} ${String(cur || 'eur').toUpperCase()}`;
const firstName = name => String(name || '').trim().split(/\s+/)[0] || '';

// Unlock codes: a letter, the number, then four random characters, e.g. "m45k7qx" for nº 045.
// No 0/o, 1/l/i, so they can be typed from paper. Kept in orders.unlock_code; only the buyer gets it.
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function unlockCode(edition) {
  const r = crypto.getRandomValues(new Uint8Array(5));
  const c = i => CODE_CHARS[r[i] % CODE_CHARS.length];
  const letter = CODE_CHARS[r[0] % 23];                     // starts with a letter, never a digit
  return `${letter}${edition}${c(1)}${c(2)}${c(3)}${c(4)}`;
}

// Shared frame: black page, bone ink, one column. Inline styles only (email clients ignore <style>).
function frame(env, title, inner) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#0b0b0b;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0b0b;"><tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:Helvetica,Arial,sans-serif;color:#E8E4DA;">
<tr><td style="padding:0 0 22px;"><img src="${site(env)}brand/sp076-wordmark.png" width="150" alt="SP076" style="display:block;border:0;"></td></tr>
${inner}
<tr><td style="padding:30px 0 0;border-top:1px dashed #444;font-size:12px;line-height:1.6;color:#8d8a83;">
sp076 · archive 01 · <a href="${site(env)}" style="color:#8d8a83;">sp076.com</a><br>
questions? just reply to this email.
</td></tr>
</table></td></tr></table></body></html>`;
}

const p = (html, extra = '') => `<tr><td style="padding:0 0 16px;font-size:16px;line-height:1.55;${extra}">${html}</td></tr>`;

function thanksEmail(rows, env) {
  rows = [].concat(rows);
  const o = rows[0], many = rows.length > 1, hi = firstName(o.name);
  const nums = rows.map(r => `nº ${label(r.edition)}`);
  const subject = many ? `${nums.join(', ')} are yours` : `${nums[0]} is yours`;

  const text = [
    `${hi ? `${hi}, ` : ''}thank you.`, '',
    many ? `you just took ${nums.join(', ')} out of the archive. each one is the only one: nobody else will ever wear these prints.`
         : `you just took ${nums[0]} out of the archive. it's the only one: nobody else will ever wear this print.`, '',
    ...rows.flatMap(r => [`nº ${label(r.edition)} · size ${r.size}`, `your code: ${r.unlock_code}`, `see it: ${site(env)}mail/SP076-${pad(r.edition)}.png`, '']),
    'keep your code. it belongs to the number, and only you have it.',
    'soon it will unlock things on sp076.com that only the owner can see.', '',
    'what happens now:',
    '1. we print it for you (usually 2 to 5 working days).',
    '2. it ships straight to your door. you get another email when it leaves the printer.', '',
    'care: wash it inside out, cold (30°), and never iron on the print.', '',
    `order ${o.reference}${o.amount_total != null ? ` · ${money(o.amount_total, o.currency)}` : ''}`, '',
    'sp076',
  ].join('\n');

  const pieces = rows.map(r => `
<tr><td style="padding:6px 0 22px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#111;border:1px solid #2a2a2a;">
  <tr><td align="center" style="padding:18px 18px 6px;"><img src="${site(env)}mail/SP076-${pad(r.edition)}.png" width="420" alt="the print of nº ${esc(label(r.edition))}" style="display:block;width:100%;max-width:420px;height:auto;border:0;"></td></tr>
  <tr><td style="padding:8px 18px 18px;">
    <div style="font-size:34px;font-weight:800;letter-spacing:-1px;">nº ${esc(label(r.edition))}</div>
    <div style="font-size:13px;color:#8d8a83;padding:2px 0 14px;">size ${esc(r.size)} · one of one</div>
    <div style="font-size:12px;color:#8d8a83;text-transform:lowercase;">your code</div>
    <div style="display:inline-block;margin-top:4px;padding:8px 14px;border:1px dashed #E8E4DA;font-family:'Courier New',monospace;font-size:24px;letter-spacing:3px;">${esc(r.unlock_code)}</div>
  </td></tr></table>
</td></tr>`).join('');

  const html = frame(env, subject, [
    p(`<span style="font-size:30px;font-weight:800;line-height:1.1;">${hi ? `${esc(hi)}, ` : ''}thank you.</span>`),
    p(many ? `you just took <b>${esc(nums.join(', '))}</b> out of the archive. each one is the only one: nobody else will ever wear these prints.`
           : `you just took <b>${esc(nums[0])}</b> out of the archive. it's the only one: nobody else will ever wear this print.`),
    pieces,
    p(`keep your code. it belongs to the number, and only you have it. soon it will unlock things on sp076.com that only the owner can see.`),
    p(`<b>what happens now</b><br>1. we print it for you (usually 2 to 5 working days).<br>2. it ships straight to your door. you get another email when it leaves the printer.`),
    p(`<b>care</b><br>wash it inside out, cold (30°), and never iron on the print.`, 'color:#bdb9b0;'),
    p(`order ${esc(o.reference)}${o.amount_total != null ? ` · ${esc(money(o.amount_total, o.currency))}` : ''}`, 'font-size:13px;color:#8d8a83;'),
  ].join(''));
  return { subject, text, html };
}

function shippedEmail(rows, env, { trackingUrl, trackingCode }) {
  rows = [].concat(rows);
  const o = rows[0], many = rows.length > 1, hi = firstName(o.name);
  const nums = rows.map(r => `nº ${label(r.edition)}`).join(', ');
  const subject = many ? `${nums} are on their way` : `${nums} is on its way`;
  // Standard shipping can go as letter post with no tracking at all; then say so instead of "tracking code: null".
  const track = trackingUrl ? `track it: ${trackingUrl}` : trackingCode ? `tracking code: ${trackingCode}`
    : 'it goes by standard post, so there is no tracking link. it usually arrives within a week.';
  const text = [
    `${hi ? `${hi}, ` : ''}it's printed and it's moving.`, '',
    `${nums} left the printer and ${many ? 'are' : 'is'} on the way to you.`, '',
    track, trackingUrl && trackingCode ? `tracking code: ${trackingCode}` : '', '',
    'care: wash it inside out, cold (30°), and never iron on the print.', '',
    `order ${o.reference}`, '', 'sp076',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  const html = frame(env, subject, [
    p(`<span style="font-size:30px;font-weight:800;line-height:1.1;">${hi ? `${esc(hi)}, ` : ''}it's printed and it's moving.</span>`),
    p(`<b>${esc(nums)}</b> left the printer and ${many ? 'are' : 'is'} on the way to you.`),
    trackingUrl ? p(`<a href="${esc(trackingUrl)}" style="display:inline-block;padding:12px 20px;background:#E8E4DA;color:#0b0b0b;text-decoration:none;font-weight:700;">track your parcel</a>`) : '',
    trackingCode ? p(`tracking code: <span style="font-family:'Courier New',monospace;">${esc(trackingCode)}</span>`, 'font-size:14px;') : '',
    !trackingUrl && !trackingCode ? p('it goes by standard post, so there is no tracking link. it usually arrives within a week.') : '',
    p(`<b>care</b><br>wash it inside out, cold (30°), and never iron on the print.`, 'color:#bdb9b0;'),
    p(`order ${esc(o.reference)}`, 'font-size:13px;color:#8d8a83;'),
  ].join(''));
  return { subject, text, html };
}

export { thanksEmail, shippedEmail, unlockCode };
