-- 2026-11-30: allow city editions past 100 (210 Athens, 212 New York).
-- SQLite can't change a CHECK in place, so the editions table is rebuilt with its rows kept.
-- Run once on the live database, BEFORE deploying the Worker that sells 210 and 212:
--   npx wrangler d1 execute sp076 --remote --file=migrations/0002-extra-city-editions.sql
PRAGMA defer_foreign_keys = on;
CREATE TABLE editions_new (
  id             INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 100 OR id IN (210, 212)),
  status         TEXT    NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold')),
  reserved_until INTEGER,
  hold_token     TEXT,
  session_id     TEXT,
  size           TEXT,
  ip_hash        TEXT
);
INSERT INTO editions_new (id, status, reserved_until, hold_token, session_id, size, ip_hash)
  SELECT id, status, reserved_until, hold_token, session_id, size, ip_hash FROM editions;
DROP TABLE editions;
ALTER TABLE editions_new RENAME TO editions;
INSERT OR IGNORE INTO editions (id) VALUES (210), (212);
