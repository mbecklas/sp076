-- 2026-11-30: allow city editions past 100 (210 Athens, 212 New York).
-- SQLite can't change a CHECK in place, so the editions table is rebuilt with its rows kept.
-- orders points at editions, so it is set aside first and rebuilt afterwards with the same
-- definition and rows (dropping editions while orders still points at it breaks the foreign key).
-- Run once on the live database, BEFORE deploying the Worker that sells 210 and 212:
--   npx wrangler d1 execute sp076 --remote --file=migrations/0002-extra-city-editions.sql
-- D1 runs the file as one batch: if any step fails, nothing changes.

CREATE TABLE orders_keep AS SELECT * FROM orders;
DROP TABLE orders;

CREATE TABLE editions_new (
  id             INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 100 OR id IN (210, 212)),   -- 210 Athens, 212 New York
  status         TEXT    NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold')),
  reserved_until INTEGER,          -- unix seconds; a hold past this time counts as free
  hold_token     TEXT,             -- random id for this hold, used to cancel it
  session_id     TEXT,             -- Stripe Checkout session for this hold
  size           TEXT,
  ip_hash        TEXT              -- hashed visitor IP, to stop one person holding many numbers
);
INSERT INTO editions_new (id, status, reserved_until, hold_token, session_id, size, ip_hash)
  SELECT id, status, reserved_until, hold_token, session_id, size, ip_hash FROM editions;
DROP TABLE editions;
ALTER TABLE editions_new RENAME TO editions;
INSERT OR IGNORE INTO editions (id) VALUES (210), (212);

CREATE TABLE orders (
  id               TEXT PRIMARY KEY,
  edition          INTEGER NOT NULL UNIQUE REFERENCES editions(id),
  size             TEXT    NOT NULL,
  email            TEXT,
  name             TEXT,
  phone            TEXT,
  address_json     TEXT,
  amount_total     INTEGER,        -- in cents
  currency         TEXT,
  created_at       INTEGER NOT NULL,
  reference        TEXT    NOT NULL, -- SP076-042-XXXX, shown to the customer and sent to Gelato
  gelato_order_id  TEXT,
  gelato_status    TEXT,
  gelato_error     TEXT,
  tracking_code    TEXT,
  tracking_url     TEXT,
  shipped_email_at INTEGER
);
INSERT INTO orders (id, edition, size, email, name, phone, address_json, amount_total, currency, created_at, reference,
                    gelato_order_id, gelato_status, gelato_error, tracking_code, tracking_url, shipped_email_at)
  SELECT id, edition, size, email, name, phone, address_json, amount_total, currency, created_at, reference,
         gelato_order_id, gelato_status, gelato_error, tracking_code, tracking_url, shipped_email_at FROM orders_keep;
DROP TABLE orders_keep;
