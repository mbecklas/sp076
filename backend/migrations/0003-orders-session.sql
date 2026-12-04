-- 2026-12-04: one checkout can hold several hoodies (the crate on the site).
-- Each hoodie keeps its own orders row; rows from the same Stripe Checkout share session_id and reference.
-- Adding a column needs no table rebuild, so orders and editions keep their rows and foreign key.
-- Run once on the live database, BEFORE deploying the Worker that sells crates:
--   npx wrangler d1 execute sp076 --remote --file=migrations/0003-orders-session.sql

ALTER TABLE orders ADD COLUMN session_id TEXT;   -- Stripe Checkout session; before crates this was always the row id
UPDATE orders SET session_id = id WHERE session_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_session ON orders (session_id);
