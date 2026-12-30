# Deploying the relay (later, by a human)

Nothing here has been run. Dev and tests need no account. Run these from `cloud/`.

| Step | Command | Success |
|---|---|---|
| 1. Install | `npm ci` | `node_modules/` exists |
| 2. Build the PWA (other dev's `phone/`) | see `phone/README` | `phone/dist/index.html` exists (otherwise the placeholder page is deployed) |
| 3. Log in | `npx wrangler login` | browser opens; `npx wrangler whoami` shows the account |
| 4. Deploy | `npx wrangler deploy` | prints `https://crate-drop.ncllc.workers.dev` |
| 5. Smoke test | `curl -sI https://crate-drop.ncllc.workers.dev/p` | `200` and a `content-security-policy` header |
| 6. End to end | `RELAY_URL=https://crate-drop.ncllc.workers.dev node test/e2e/run.mjs` | `e2e: PASS` (makes and then deletes one test Mac) |

Then set the device's relay: `make setup RELAY_URL=https://crate-drop.ncllc.workers.dev`.

Notes
- `wrangler deploy` runs `node scripts/prepare-assets.mjs` first (the `[build]` step), which copies
  `phone/dist` into `cloud/.assets`, or the placeholder if the PWA isn't built.
- The Worker's name is `crate-drop`; the account's subdomain is `ncllc`, so the URL is
  `https://crate-drop.ncllc.workers.dev`. That origin is also in `ALLOWED_ORIGINS` (`wrangler.toml`).
  Requests from the Worker's own origin are always allowed, so a custom domain later needs no change.
- Free plan: SQLite Durable Objects are included; no card needed.
- The first deploy applies migration `v1` (creates the `Mailbox` and `Directory` classes). Never
  rename or delete those classes without a new migration: that deletes every Mac's data.
- Routing (approved): phone routes carry no `mac_id`, so the Worker finds the Mac's Mailbox through a
  `Directory` entry keyed by `SHA-256(token)`. It is routing only; the Mailbox still checks the token.
- No secrets to set: the Worker holds no keys. Tokens are made per Mac and per phone at run time.
- Logs: `npx wrangler tail` shows one JSON line per request (`rid, route, status, in, out`).
  Automatic invocation logs are off (`wrangler.toml`), so URLs and headers are not recorded.
- Roll back: `npx wrangler rollback`.
