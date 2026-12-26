# SP076 shop backend

One Cloudflare Worker that sells the 100 numbered hoodies and sends each paid order to Spreadconnect for printing.

```
shop page ──► Worker ──► holds the number (D1 database, 30 min)
                    ──► Stripe Checkout (customer pays, gives address)
Stripe ──"paid"──► Worker ──► marks it sold ──► Spreadconnect order with that number's print files
Spreadconnect ──"shipped"──► Worker ──► stores tracking ──► emails the customer
```

Running costs while selling: Cloudflare free tier, no monthly fees. You pay Stripe's fee per sale
and Spreadconnect's price per hoodie (about €30.60 with front and back, plus shipping).

## What it guarantees

- **A number is sold once.** It is held in one atomic database step before payment. The hold lasts
  32 minutes and Stripe's checkout closes after 31, so a payment can never land on a number someone
  else has. Cancelling on Stripe's page frees the number straight away; abandoned checkouts free it
  when Stripe expires them.
- **A crate checks out as one order.** Visitors collect up to 5 numbers in a crate (the site's cart,
  kept in their browser; nothing is held while it sits there). At checkout every number is held under
  one token, or none is: if one was taken meanwhile, the rest are given back and the site crosses it
  out. One Stripe payment, shipping charged once, one Spreadconnect order and parcel. Each hoodie still gets
  its own orders row; rows of one checkout share `session_id` and `reference`.
- **One visitor can have at most 2 checkouts open at a time**, so nobody can block the whole run.
- **Repeated webhooks are harmless.** Orders are keyed by the Stripe session; Spreadconnect is only
  called if the order has no Spreadconnect id yet (or, when live, isn't confirmed yet), and a failed call
  makes Stripe retry later.
- **No sale for a size the printer can't make.** Checkout refuses a size Spreadconnect has out of stock
  for the black hoodie (`GET /stock/productType/20`, cached 10 minutes). `/api/editions` lists them in
  `soldOutSizes` so the site can grey them out.
- **Print files stay private.** They ship with the Worker as static assets, but every request goes
  through the Worker first (`run_worker_first`), so they can't be browsed. Spreadconnect gets links that
  are signed and stop working after 14 days.
- **Nothing is printed by accident.** `PRINT_ORDERS = "draft"`: orders wait in Spreadconnect as NEW,
  unconfirmed. Only `"live"` picks a shipping type and confirms them, which prints and charges.

## One-time setup

You need accounts at Cloudflare (free), Stripe and Spreadconnect. Run these in `backend/`.

1. Install the tools: `npm install`
2. Log in to Cloudflare: `npx wrangler login`
3. Create the database: `npx wrangler d1 create sp076`. Copy the `database_id` it prints into
   `wrangler.toml`. Then: `npm run db:remote`
4. Print files: nothing to do. The files in `../prints` (Spreadconnect's are in `../prints/spreadconnect/front`
   and `/back`, `SP076-NNN-front.png` / `-back.png`) are uploaded with every `npm run deploy` as private
   static assets (free plan, no card). The Worker only serves them through signed links. (If you ever
   enable R2 instead, bind a bucket as `PRINTS` and run `npm run upload-prints`; the Worker prefers it.)
5. Add the secrets (each command asks for the value):
   ```
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   npx wrangler secret put SPREADCONNECT_API_KEY
   npx wrangler secret put SPREADCONNECT_WEBHOOK_SECRET
   npx wrangler secret put FILE_SIGNING_SECRET
   npx wrangler secret put IP_SALT
   ```
   Make up long random strings for the last three. `.dev.vars.example` says where each key comes from.
6. The hoodie is set in `wrangler.toml`: product type 20 (Men's Premium Hoodie), black (appearance 2),
   sizes S/M/L/XL = ids 2/3/4/5. Where each print sits is per number, in
   `../prints/spreadconnect/positions.json` (`{ front: { "42": { offsetX, offsetY, width, height } }, back: … }`,
   mm from the print area's top-left), written by the crop script with the tight-cropped files.
   Spreadconnect stretches a file into its box, so a file and its box must come from the same crop run.
   A missing or oversized box (over 349.5 x 449.5 mm, half a mm under the DD max of 350 x 450) stops that order with an alert instead of printing it wrong.
7. Deploy: `npm run deploy`. Put the address it prints into `WORKER_URL` in `wrangler.toml` and
   deploy again.
8. Stripe → Developers → Webhooks → add endpoint `https://<worker>/api/stripe/webhook` with the events
   `checkout.session.completed`, `checkout.session.expired`,
   `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`.
   Copy its signing secret into `STRIPE_WEBHOOK_SECRET` (step 5).
9. Spreadconnect webhooks: put the API key and the same webhook secret in `.dev.vars`, then
   `node scripts/spreadconnect-subscribe.mjs` lists the subscriptions and `--apply` subscribes
   `Shipment.sent`, `Order.processed`, `Order.cancelled` and `Order.needs-action` to
   `https://api.sp076.com/api/spreadconnect/webhook`. Spreadconnect signs each call (`X-SPRD-SIGNATURE`,
   Base64 HMAC-SHA256 of the body with that secret); unsigned or wrongly signed calls get a 401.
10. Deploy the site (see below). `index.html` keeps an empty `sp076-api` meta tag, which makes it a
    demo that charges nothing; the build fills in the Worker address.

## The public site

The shop page is served at **https://sp076.com** by a second, static-only Worker named `sp076`,
configured in `../site/wrangler.toml`. This shop Worker answers on **https://api.sp076.com** (and on
its workers.dev address, where the test-mode Stripe webhook points). Use
`https://api.sp076.com/api/...` for the live-mode Stripe webhook and the Spreadconnect webhooks.

    npm run deploy:site

This runs `../tools/build-site.mjs`, which copies only the public files into `../dist/` (never
`prints/`, `backend/`, backups or drafts), sets the API address in the meta tag, and writes `_headers`
with a Content-Security-Policy. The policy allows the page's inline script by its hash, so always
deploy through this command after editing `index.html`. To build for another API address:
`node ../tools/build-site.mjs https://<api>` (default `https://api.sp076.com`).

The shop Worker's `SITE_URL` (Stripe's return address) and `ALLOWED_ORIGINS` must match the site's
address. Update both in `wrangler.toml` and run `npm run deploy` when the site moves.

## Notes from the site ("write to us")

The page's "write to us" form posts to `POST /api/message`. Every note is saved in the `messages`
table (limits: 5 per visitor per hour, 200 a day; a hidden field catches bots). It is also emailed to
you once email is set up:

1. Cloudflare dashboard -> sp076.com -> **Email -> Email Routing** -> turn it on (it adds the MX records).
2. Under **Destination addresses**, add your own email and click the link Cloudflare sends you.
3. From this folder: `npx wrangler secret put NOTIFY_TO` and enter that same address.

Notes come from `notes@sp076.com` (`NOTIFY_FROM`) with Reply-To set to the sender, so "reply" answers
them. To read notes without email:
`npx wrangler d1 execute sp076 --remote --command "SELECT * FROM messages ORDER BY id DESC LIMIT 20"`

## Alerts to you

The same email setup (NOTIFY_TO) also sends you:
- **SP076 sold: nº NNN (size)** for every paid order, once Spreadconnect has accepted it (draft or live).
- **ACTION NEEDED: ... Spreadconnect refused it** the first time Spreadconnect rejects a paid order,
  with its reason. Stripe keeps retrying for up to 3 days; a sale email follows if a retry succeeds.
- **ACTION NEEDED: Spreadconnect cancelled / needs you for ...** when its webhook says an order was
  cancelled or is stuck (`Order.needs-action`, with the reason).

- **Thank-you email NOT sent** if Gmail refused the customer's thank-you email, with their codes so
  you can send them by hand.

Worker logs are kept in the dashboard (`[observability]`): Workers & Pages -> sp076-shop -> Logs.

## Customer emails (Gmail)

Cloudflare Email Routing can only write to verified addresses (yours), so customer emails go out
through Gmail's SMTP server from `GMAIL_USER` (sp076.movement@gmail.com), logged in with a Google
**App Password** (needs 2-step verification on that account): `npx wrangler secret put GMAIL_APP_PASSWORD`.
Without it, no customer emails are sent. Code: `src/mail.js` (sending), `src/emails.js` (texts).

- **Thank-you**, right after payment: their print, the number, size, and the **unlock code** for each
  hoodie (`orders.unlock_code`, e.g. `m45k7qx` for nº 045: a letter, the number, four characters).
  Sent once per order (`thanks_email_at`). The test hoodie (00/00) gets one too, with a sample code.
- **Shipped**, when Spreadconnect's `Shipment.sent` webhook brings tracking: link and code.
- The pictures are `https://sp076.com/mail/SP076-NNN.png`, made from the back print files by
  `python ../tools/make-mail-images.py`. Re-run it after re-rendering prints, then `npm run deploy:site`.
- Gmail allows about 500 emails a day. If Google blocks a login, emails fail and you get an alert.

## Testing before going live

- Use Stripe **test keys** (`sk_test_…`) and pay with card `4242 4242 4242 4242`.
- Keep `PRINT_ORDERS = "draft"`: orders appear in Spreadconnect as NEW but nothing is produced or charged.
- Locally:
  1. `cp .dev.vars.example .dev.vars` and fill it in.
  2. `npm run db:local`.
  3. `npm run dev` (Worker on http://localhost:8787).
  4. `stripe listen --forward-to localhost:8787/api/stripe/webhook` (Stripe CLI).
- `npm test` checks signatures, the crate, emails and the Spreadconnect order payload.
- To test without touching Spreadconnect, run a small stand-in server and start the Worker with
  `--var SPREADCONNECT_API_URL:http://127.0.0.1:<port>`; never set it on the live Worker.
- Spreadconnect can fake its webhooks for an order: `POST /orders/{id}/simulate/shipment-sent` (also
  `order-processed`, `order-cancelled`); the docs list these under its staging environment.
- On Windows, stop `wrangler dev` with Ctrl+C in its own terminal. Killing it any other way can leave
  `workerd.exe` running on port 8787, which makes the next run hang.

## Release lock

`SALES_OPEN` in `wrangler.toml` is when checkout opens. Before that the Worker refuses every checkout, and
the site shows the opening time on the check-out button (visitors can already fill their crate). The page
unlocks by itself at that moment. Set it to `"closed"` as an off switch, or `""` for always open, then deploy.
Payments already under way still go through: the lock only stops new checkouts.

To place a real order before the opening:
1. From this folder: `npx wrangler secret put EARLY_ACCESS_KEY`, and enter a long random word of your own.
2. Open `https://sp076.com/#early=THAT-WORD` once. That browser can then check out early.
3. After the opening: `npx wrangler secret delete EARLY_ACCESS_KEY`.

## Going live

1. Swap in Stripe live keys and the live webhook secret.
2. Order one hoodie yourself with `PRINT_ORDERS = "draft"` and check the order in Spreadconnect's
   dashboard: the files, the placement and the address.
3. Make sure Spreadconnect has a payment method, set `PRINT_ORDERS = "live"` and deploy.

## Database note

The `orders` columns `gelato_order_id`, `gelato_status` and `gelato_error` keep their old names (to
avoid a migration) but now hold the Spreadconnect order id, its state (NEW, CONFIRMED, PROCESSED, SENT,
CANCELLED, NEEDS_ACTION) and the last error.

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/editions` | `{ sold: [...], held: [...], available, pricing, soldOutSizes }` |
| POST | `/api/checkout` | body `{ items: [{ edition, size }, …], zone }` (or the older `{ edition, size, zone }`), returns `{ url }` for Stripe Checkout; 409 with `gone: [...]` if a number was taken, or with `soldOutSizes` if the printer is out of a size |
| POST | `/api/release` | body `{ hold }`: frees every number in that checkout when the customer cancels |
| GET | `/api/order?session_id=` | order status for the thank-you screen |
| POST | `/api/stripe/webhook` | Stripe events (signature checked) |
| POST | `/api/spreadconnect/webhook` | Spreadconnect events: shipped, processed, cancelled, needs action (signature checked) |
| GET | `/files/...?exp=&sig=` | signed print-file links for Spreadconnect |
