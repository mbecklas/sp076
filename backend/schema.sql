-- SP076 shop database (Cloudflare D1 / SQLite)
-- Apply with:  npx wrangler d1 execute sp076 --file=schema.sql          (local)
--              npx wrangler d1 execute sp076 --file=schema.sql --remote (live)

-- One row per hoodie number. A number is either free, held while someone is
-- in Stripe Checkout, or sold. Holds expire on their own (reserved_until).
CREATE TABLE IF NOT EXISTS editions (
  id             INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 100 OR id IN (210, 212)),   -- 210 Athens, 212 New York
  status         TEXT    NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold')),
  reserved_until INTEGER,          -- unix seconds; a hold past this time counts as free
  hold_token     TEXT,             -- random id for this hold, used to cancel it
  session_id     TEXT,             -- Stripe Checkout session for this hold
  size           TEXT,
  ip_hash        TEXT              -- hashed visitor IP, to stop one person holding many numbers
);

-- One row per paid hoodie. A checkout (the crate on the site) can hold several hoodies: their rows
-- share session_id (the Stripe Checkout session) and reference. The first row's id is the session id,
-- the others are "<session id>:<number>", so a repeated Stripe webhook can never create a second order.
CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  session_id       TEXT,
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
  shipped_email_at INTEGER,
  unlock_code      TEXT,           -- the owner's secret code for this number (in the thank-you email)
  thanks_email_at  INTEGER         -- when the thank-you email went out
);
CREATE INDEX IF NOT EXISTS orders_session ON orders (session_id);
CREATE UNIQUE INDEX IF NOT EXISTS orders_unlock_code ON orders (unlock_code);

-- All 100 numbers start free.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
INSERT OR IGNORE INTO editions (id) SELECT i FROM n;
INSERT OR IGNORE INTO editions (id) VALUES (210), (212);   -- city editions past 100

-- Notes sent from the site's "write to us" form. Kept even if the email to the owner fails.
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  kind       TEXT    NOT NULL,     -- question | feedback | order
  name       TEXT,
  email      TEXT,                 -- optional: only if they want an answer
  edition    INTEGER,              -- the number they were looking at
  body       TEXT    NOT NULL,
  ip_hash    TEXT,                 -- hashed visitor IP, for the rate limit
  emailed    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_ip ON messages (ip_hash, created_at);
