-- 2026-12-07: every sold hoodie gets a secret unlock code, sent in the thank-you email.
-- Adding columns needs no table rebuild. Run once on the live database, BEFORE deploying the Worker:
--   npx wrangler d1 execute sp076 --remote --file=migrations/0004-unlock-codes.sql

ALTER TABLE orders ADD COLUMN unlock_code TEXT;       -- the owner's code for this number
ALTER TABLE orders ADD COLUMN thanks_email_at INTEGER; -- when the thank-you email went out
CREATE UNIQUE INDEX IF NOT EXISTS orders_unlock_code ON orders (unlock_code);
