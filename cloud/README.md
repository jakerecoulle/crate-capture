# cloud/: the phone relay (Cloudflare Worker + Durable Objects)

Wire format: [`contracts/relay-v1.md`](../contracts/relay-v1.md). Design: `.team/v2/design/relay.md` §1–4.
Deploying: [DEPLOY.md](DEPLOY.md).

```
make cloud        # npm ci
make cloud-test   # vitest inside workerd (Miniflare) + reference crypto tests
make cloud-e2e    # wrangler dev on 127.0.0.1:47905 (inspector 47906) + Node device and phone
cd cloud && npm run dev   # wrangler dev on 47905 by hand
```

## Pieces

| File | What |
|---|---|
| `src/index.ts` | Worker: routes, input checks, CORS, CSP and security headers, logs, PWA assets |
| `src/mailbox.ts` | `Mailbox` DO, one per `mac_id` (`idFromName(mac_id)`): SQLite tables `meta`, `pairing`, `phones`, `drops`, `chunks`; the Mac's WebSocket; the alarm |
| `src/directory.ts` | `Directory` DO, one per key (`idFromName(key)`): pairing-code index, token routing, IP rate limits |
| `test/e2e-crypto.mjs` | reference AES-256-GCM chunk + meta crypto (`node:crypto`) for the device and PWA devs to compare against |

## Decisions

- **Pairing-code index: a deterministic DO per code** (`Directory` named `code:<CODE>`). It holds
  `mac_id`, the expiry and the try counter, so codes are unique across Macs without a global
  bottleneck. Generating a code reserves `code:<CODE>` (retrying on a live collision), then stores it in
  the Mac's `pairing` table. A claim counts a try on `code:<CODE>` and the Mailbox checks the code
  itself (expiry, single use), so the index is never the only guard.
- **Token routing: a deterministic DO per token hash** (`tok:<sha256(token)>` → `mac_id`). The phone
  routes (`/v1/drops/…`) carry no `mac_id`, so the Worker needs this to find the Mailbox. It is
  routing only (approved by the leader): the Mailbox authenticates every call against its own hashes (SHA-256, constant-time
  compare with `crypto.subtle.timingSafeEqual`). Revoke and reset delete the routing entries too.
- **Rate limits:** `POST /v1/macs` 10/h per IP and claims 5/h per IP (`Directory` `rl:<bucket>:<ip>`,
  fixed window); 5 tries per code; 60 new drops/h per phone and 2 GB pending per Mac (in the Mailbox).
- **Sizes:** at most 100 chunks per drop (100 MiB of audio). Every chunk but the last must be exactly
  1 MiB + 16 bytes, and the last must make the total equal `X-Bytes`, so a drop can't grow past what
  it declared.
- **One socket per Mac:** the second gets `ALREADY_CONNECTED` and close 4009. Exception: if the
  current socket has sent nothing (no ping, no message) for 90 s it's treated as half-open, closed with
  4008, and the new one is accepted; otherwise a crashed device would lock its Mac out until the
  platform noticed.
- **One alarm** per Mailbox covers redelivery (60 s after a push with no ack, only while a socket is
  up), expiry (undelivered audio after 7 days → `expired`), and status-row cleanup (7 days after the
  final state). A `failed` ack with `retryable: true` keeps the chunks until the drop's 7-day expiry and
  `POST /v1/drops/{id}/retry` sets it back to `uploaded` and pushes it; any other failure deletes the
  chunks and its retry is 409 (leader ruling 1). `created_at` in frames is ISO 8601 UTC with ms. On every connect `waiting` drops are re-sent too (ruling 6) but
  stay `waiting` and off the 60 s clock. Status rows keep `status`, `track_number`, `bar`, `code`, `message`; never
  `track_name` or the encrypted meta.
- **Logs:** one JSON line per request: `rid, route` (the template, e.g. `PUT /v1/drops/:drop`), `status,
  in, out` (bytes). No ids, bodies, tokens or names.
