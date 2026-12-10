// Customer emails: the Gmail SMTP conversation (against a fake server), the message format,
// unlock codes, and what the thank-you and shipped emails say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendMail, buildMessage } from '../src/mail.js';
import { thanksEmail, shippedEmail, unlockCode } from '../src/emails.js';

// A fake SMTP server behind a cloudflare:sockets-shaped object. `script` maps command -> reply.
function fakeSmtp({ authOk = true } = {}) {
  const log = [], enc = new TextEncoder(), dec = new TextDecoder();
  let push, inData = false, data = '';
  const readable = new ReadableStream({ start(c) { push = s => c.enqueue(enc.encode(s)); push('220 smtp.gmail.com ESMTP ready\r\n'); } });
  const writable = new WritableStream({ write(chunk) {
    const s = dec.decode(chunk);
    if (inData) { data += s; if (data.endsWith('\r\n.\r\n')) { inData = false; log.push(['DATA-BODY', data]); push('250 2.0.0 OK queued\r\n'); } return; }
    const line = s.replace(/\r\n$/, ''); log.push(line);
    if (line.startsWith('EHLO')) push('250-smtp.gmail.com at your service\r\n250-AUTH LOGIN PLAIN\r\n250 SMTPUTF8\r\n');
    else if (line.startsWith('AUTH PLAIN')) push(authOk ? '235 2.7.0 Accepted\r\n' : '535-5.7.8 Username and Password not accepted.\r\n535 5.7.8 Learn more\r\n');
    else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) push('250 2.1.0 OK\r\n');
    else if (line === 'DATA') { inData = true; push('354 Go ahead\r\n'); }
    else if (line === 'QUIT') push('221 bye\r\n');
  } });
  const socket = { readable, writable, close: async () => {} };
  const opened = [];
  return { log, opened, connect: (addr, opts) => { opened.push([addr, opts]); return socket; } };
}
const env = { GMAIL_USER: 'sp076.movement@gmail.com', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop', SITE_URL: 'https://sp076.com/' };
const msg = { to: 'ana@example.com', subject: 'nº 045/100 is yours', text: 'hello\n.starts with a dot', html: '<p>hello</p>' };

test('sends through smtp.gmail.com:465 with TLS, logs in, and delivers the message', async () => {
  const s = fakeSmtp();
  assert.equal(await sendMail(env, msg, s.connect), true);
  assert.deepEqual(s.opened[0], [{ hostname: 'smtp.gmail.com', port: 465 }, { secureTransport: 'on' }]);
  const auth = Buffer.from(s.log.find(l => typeof l === 'string' && l.startsWith('AUTH PLAIN')).slice(11), 'base64').toString();
  assert.equal(auth, '\0sp076.movement@gmail.com\0abcdefghijklmnop');      // spaces in the app password are dropped
  assert.ok(s.log.includes('MAIL FROM:<sp076.movement@gmail.com>'));
  assert.ok(s.log.includes('RCPT TO:<ana@example.com>'));
  const body = s.log.find(l => Array.isArray(l))[1];
  assert.match(body, /^From: SP076 <sp076\.movement@gmail\.com>\r\n/m);
  assert.match(body, /^Subject: =\?UTF-8\?B\?/m);                             // "nº" needs encoding
  assert.match(body, /multipart\/alternative/);
  assert.ok(body.endsWith('\r\n.\r\n'));
});

test('a refused login returns false instead of throwing', async () => {
  assert.equal(await sendMail(env, msg, fakeSmtp({ authOk: false }).connect), false);
});

test('does nothing without the password or a valid address', async () => {
  const s = fakeSmtp();
  assert.equal(await sendMail({ ...env, GMAIL_APP_PASSWORD: '' }, msg, s.connect), false);
  assert.equal(await sendMail(env, { ...msg, to: 'not an email' }, s.connect), false);
  assert.equal(await sendMail(env, { ...msg, to: 'a@b.com\r\nRCPT TO:<x@y.com>' }, s.connect), false);   // no header injection
  assert.equal(s.opened.length, 0);
});

test('message: decodes back to the same text and html, header lines cannot be injected', () => {
  const raw = buildMessage({ from: 'a@b.com', to: 'c@d.com', subject: 'hi\r\nBcc: evil@x.com', text: 'ünïcode text', html: '<b>x</b>' });
  assert.doesNotMatch(raw, /^Bcc:/m);
  const parts = raw.split(/--sp076-[0-9a-f-]+/);
  const decode = part => Buffer.from(part.split('\r\n\r\n')[1].replace(/\s+/g, ''), 'base64').toString('utf8');
  assert.equal(decode(parts[1]), 'ünïcode text');
  assert.equal(decode(parts[2]), '<b>x</b>');
});

test('unlock codes: letter, the number, four characters; unambiguous and different each time', () => {
  const codes = Array.from({ length: 200 }, () => unlockCode(45));
  for (const c of codes) assert.match(c, /^[a-hjkmnp-z]45[a-hjkmnp-z2-9]{4}$/);
  assert.ok(new Set(codes).size > 190);
  assert.match(unlockCode(212), /^[a-z]212[a-z2-9]{4}$/);
});

const rows = [{ edition: 45, size: 'M', name: 'Ana Silva', email: 'ana@example.com', reference: 'SP076-045-ABCD', amount_total: 6400, currency: 'eur', unlock_code: 'm45k7qx' }];

test('thank-you email: name, number, code, picture, order and next steps', () => {
  const m = thanksEmail(rows, env);
  assert.equal(m.subject, 'nº 045/100 is yours');
  assert.match(m.text, /^ana, thank you\./i);
  assert.match(m.text, /your code: m45k7qx/);
  assert.match(m.text, /SP076-045-ABCD · 64\.00 EUR/);
  assert.match(m.html, /https:\/\/sp076\.com\/mail\/SP076-045\.png/);
  assert.match(m.html, />m45k7qx</);
  assert.match(m.html, /another email when it leaves the printer/);
});

test('thank-you email for a crate lists every number with its own code', () => {
  const two = [...rows, { ...rows[0], edition: 212, size: 'L', unlock_code: 'q212abcd' }];
  const m = thanksEmail(two, env);
  assert.equal(m.subject, 'nº 045/100, nº 212 are yours');
  assert.match(m.text, /m45k7qx[\s\S]*q212abcd/);
  assert.match(m.html, /SP076-212\.png/);
});

test('names and codes are escaped in the html', () => {
  const m = thanksEmail([{ ...rows[0], name: '<script>x</script>' }], env);
  assert.doesNotMatch(m.html, /<script>/);
});

test('shipped email without any tracking says so, never "null"', () => {
  const m = shippedEmail(rows, env, { trackingUrl: null, trackingCode: null });
  assert.doesNotMatch(m.text + m.html, /null|undefined/);
  assert.match(m.text, /no tracking link/);
  assert.match(m.html, /no tracking link/);
});

test('shipped email: tracking link and code', () => {
  const m = shippedEmail(rows, env, { trackingUrl: 'https://track.example/123', trackingCode: 'JVGL123' });
  assert.equal(m.subject, 'nº 045/100 is on its way');
  assert.match(m.text, /track it: https:\/\/track\.example\/123/);
  assert.match(m.html, /href="https:\/\/track\.example\/123"/);
  assert.match(m.html, /JVGL123/);
});
