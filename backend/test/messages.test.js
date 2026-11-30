// Checks for the "write to us" form: input cleaning and the email sent to the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, buildNoteEmail } from '../src/index.js';

test('accepts a normal note and cleans it', () => {
  const r = parseMessage({ kind: 'feedback', name: ' Ana\r\nBcc: x@y.com ', email: 'ana@example.com', edition: 42, message: '  love it  ' });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.note, { kind: 'feedback', name: 'Ana Bcc: x@y.com', email: 'ana@example.com', edition: 42, text: 'love it' });
});

test('email is optional, unknown kinds become questions, bad editions are dropped', () => {
  const r = parseMessage({ kind: 'spam', message: 'what sizes?', edition: 'abc' });
  assert.deepEqual(r.note, { kind: 'question', name: null, email: null, edition: null, text: 'what sizes?' });
});

test('rejects empty, too long, and bad email', () => {
  assert.ok(parseMessage({ message: ' a ' }).error);
  assert.ok(parseMessage({ message: 'x'.repeat(4001) }).error);
  assert.ok(parseMessage({ message: 'hello', email: 'a@b.com\r\nBcc: evil@x.com' }).error);
  assert.ok(parseMessage({ message: 'hello', email: 'not-an-email' }).error);
  assert.ok(parseMessage(null).error);
});

test('the hidden bot field marks it as spam', () => {
  assert.equal(parseMessage({ message: 'buy pills', website: 'http://x' }).spam, true);
});

test('owner email has reply-to, encoded subject and the text', () => {
  const raw = buildNoteEmail('notes@sp076.com', 'owner@example.com',
    { kind: 'question', name: 'Zé', email: 'ze@example.com', edition: 7, text: 'Does nº 007 run big? ✌', id: 3, at: 1796000000 });
  const [head, body] = raw.split('\r\n\r\n');
  assert.match(head, /^From: SP076 site <notes@sp076\.com>\r\nTo: owner@example\.com\r\nReply-To: ze@example\.com\r\n/);
  const subject = head.match(/Subject: =\?UTF-8\?B\?(.+)\?=/)[1];
  assert.equal(Buffer.from(subject, 'base64').toString('utf8'), 'SP076 question about nº 007 from Zé');
  const text = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(text, /^Does nº 007 run big\? ✌/);
  assert.match(text, /From: Zé <ze@example\.com>/);
  assert.ok(raw.split('\r\n').every(l => l.length <= 998), 'no over-long lines');
});

test('no email given means no Reply-To', () => {
  const raw = buildNoteEmail('notes@sp076.com', 'o@example.com', { kind: 'feedback', name: null, email: null, edition: null, text: 'nice', id: 1, at: 1796000000 });
  assert.doesNotMatch(raw, /Reply-To/);
});
