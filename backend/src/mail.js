/*
 * Customer email through Gmail's SMTP server (smtp.gmail.com:465, TLS), logged in with a Google
 * App Password. Free, no extra account: GMAIL_USER (var) and GMAIL_APP_PASSWORD (secret).
 *
 *   sendMail(env, { to, subject, text, html, replyTo })  -> true / false, never throws
 *
 * The socket is opened with cloudflare:sockets; tests pass their own `connect` instead.
 */

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = s => { const bytes = enc.encode(s); let bin = ''; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); };
const wrap76 = s => s.replace(/.{1,76}/g, '$&\r\n');
const header = s => /^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;   // non-ASCII subjects and names
const cleanAddr = a => String(a || '').replace(/[\r\n<>]/g, '').trim();

// Builds the raw message: plain text plus HTML, both UTF-8, base64 encoded.
function buildMessage({ from, fromName, to, subject, text, html, replyTo, date = new Date(), id }) {
  const boundary = `sp076-${crypto.randomUUID()}`;
  const head = [
    `From: ${fromName ? `${header(fromName)} ` : ''}<${cleanAddr(from)}>`,
    `To: <${cleanAddr(to)}>`,
    ...(replyTo ? [`Reply-To: <${cleanAddr(replyTo)}>`] : []),
    `Subject: ${header(String(subject).replace(/[\r\n]+/g, ' '))}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id || crypto.randomUUID()}@sp076.com>`,
    'MIME-Version: 1.0',
  ];
  if (!html) return [...head, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(text))].join('\r\n');
  return [...head, `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(text)),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(html)),
    `--${boundary}--`, ''].join('\r\n');
}

// One SMTP conversation. `socket` has readable/writable web streams (cloudflare:sockets shape).
async function smtpSend(socket, { user, pass, from, to, raw, helo = 'sp076.com' }) {
  const reader = socket.readable.getReader(), writer = socket.writable.getWriter();
  let buf = '';
  const reply = async () => {                         // reads one (possibly multi-line) reply
    for (;;) {
      const m = buf.match(/^(?:\d{3}-[^\n]*\n)*(\d{3}) [^\n]*\n/);
      if (m) { buf = buf.slice(m[0].length); return { code: Number(m[1]), text: m[0].trim() }; }
      const { value, done } = await reader.read();
      if (done) throw new Error(`SMTP connection closed${buf ? `: ${buf.trim()}` : ''}`);
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    }
  };
  const step = async (line, ok) => {
    if (line != null) await writer.write(enc.encode(line + '\r\n'));
    const r = await reply();
    if (!ok.includes(r.code)) throw new Error(`SMTP ${line == null ? 'greeting' : line.split(' ')[0]} failed: ${r.text.slice(0, 300)}`);
    return r;
  };
  try {
    await step(null, [220]);
    await step(`EHLO ${helo}`, [250]);
    await step(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, [235]);
    await step(`MAIL FROM:<${cleanAddr(from)}>`, [250]);
    await step(`RCPT TO:<${cleanAddr(to)}>`, [250, 251]);
    await step('DATA', [354]);
    const body = raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');   // dot-stuffing
    await step(`${body}${body.endsWith('\r\n') ? '' : '\r\n'}.`, [250]);
    await writer.write(enc.encode('QUIT\r\n')).catch(() => {});
  } finally {
    reader.releaseLock(); writer.releaseLock();
    await socket.close().catch(() => {});
  }
}

const EMAIL_OK = /^[^\s@<>(),;:"\\]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

async function sendMail(env, msg, connect) {
  try {
    if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) { console.warn('Customer email off: GMAIL_USER / GMAIL_APP_PASSWORD not set'); return false; }
    if (!EMAIL_OK.test(msg.to || '')) { console.warn('Customer email skipped: no valid address'); return false; }
    if (!connect) ({ connect } = await import('cloudflare:sockets'));
    const host = env.SMTP_HOST || 'smtp.gmail.com', port = Number(env.SMTP_PORT || 465);   // overrides: local tests only
    const socket = connect({ hostname: host, port }, { secureTransport: env.SMTP_PLAIN ? 'off' : 'on' });
    const raw = buildMessage({ from: env.GMAIL_USER, fromName: 'SP076', ...msg });
    const pass = String(env.GMAIL_APP_PASSWORD).replace(/\s+/g, '');
    await smtpSend(socket, { user: env.GMAIL_USER, pass, from: env.GMAIL_USER, to: msg.to, raw });
    return true;
  } catch (err) {
    console.error('customer email failed', err.stack || err);
    return false;
  }
}

export { sendMail, buildMessage, smtpSend };
