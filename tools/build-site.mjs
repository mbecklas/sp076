// Builds the public shop site into dist/ for Cloudflare Pages.
//
//   node tools/build-site.mjs [api-url]
//
// Copies only the files the page needs (never prints/, backend/, backups or drafts), sets the
// sp076-api meta tag so the page talks to the shop Worker, and writes _headers with a strict
// Content-Security-Policy. The inline script is allowed by its sha256 hash, so the policy
// is rebuilt every time the page changes. index.html itself keeps an empty meta tag (demo mode).
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const API = (process.argv[2] || 'https://api.sp076.com').replace(/\/+$/, '');

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST);

// Public files only.
// No audio/: the music is synthesised in the page.
for (const p of ['brand', 'models', 'legal']) cpSync(join(ROOT, p), join(DIST, p), { recursive: true });
mkdirSync(join(DIST, 'subways/lines'), { recursive: true });
cpSync(join(ROOT, 'subways/CREDITS.txt'), join(DIST, 'subways/CREDITS.txt'));
cpSync(join(ROOT, 'favicon.ico'), join(DIST, 'favicon.ico'));
// One-off art (nº 00/00), PNGs only.
mkdirSync(join(DIST, 'art'));
for (const f of readdirSync(join(ROOT, 'art')).filter(f => f.endsWith('.png'))) cpSync(join(ROOT, 'art', f), join(DIST, 'art', f));
for (const f of readdirSync(join(ROOT, 'subways/lines')).filter(f => f.endsWith('-lines.png') && !f.startsWith('_'))) {
  cpSync(join(ROOT, 'subways/lines', f), join(DIST, 'subways/lines', f));
}
// Pictures for customer emails (python tools/make-mail-images.py), served at /mail/SP076-NNN.png.
if (!existsSync(join(ROOT, 'mail'))) throw new Error('mail/ is missing: run python tools/make-mail-images.py first');
cpSync(join(ROOT, 'mail'), join(DIST, 'mail'), { recursive: true });

// Page with the API set.
// LF only: browsers turn CRLF into LF before hashing inline scripts, so a CRLF file would fail the CSP.
let html = readFileSync(join(ROOT, 'index.html'), 'utf8').replace(/\r\n?/g, '\n');
const meta = '<meta name="sp076-api" content="">';
if (!html.includes(meta)) throw new Error('index.html: sp076-api meta tag not found');
html = html.replace(meta, `<meta name="sp076-api" content="${API}">`);
writeFileSync(join(DIST, 'index.html'), html);

// Hashes of inline <script> blocks (no src) for the CSP.
const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(m => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);

const csp = [
  "default-src 'self'",
  `script-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net ${hashes.join(' ')}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://image.spreadshirtmedia.net",   // printer's mockups in the crate
  "media-src 'self'",
  `connect-src 'self' data: blob: ${new URL(API).origin}`,
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

writeFileSync(join(DIST, '_headers'), `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Strict-Transport-Security: max-age=31536000
  Cross-Origin-Opener-Policy: same-origin

/models/*
  Cache-Control: public, max-age=86400
/audio/*
  Cache-Control: public, max-age=86400
`);

console.log(`Built dist/ for API ${API} (${hashes.length} inline script hash${hashes.length === 1 ? '' : 'es'})`);
