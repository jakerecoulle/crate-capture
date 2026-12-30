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

## Running it for others

Sharing your relay with friends (or strangers) is safe on the **free** plan: the relay has its own limits,
and when Cloudflare's free daily allowance runs out, it **stops answering until the next day. It never
bills you** (there is no card on a free account).

### The off switch
`RELAY_MODE` in `wrangler.toml`, under `[vars]`:

| Value | What people see |
|---|---|
| `on` (default) | Everything works. |
| `paused` | No new Macs and no new uploads ("The shared relay is paused"). Recordings already uploaded still reach their Mac. |
| `off` | Nothing works. The pairing link shows "This relay is off for now". Nothing is deleted. |

To change it:
1. Edit the line `RELAY_MODE = "on"` in `cloud/wrangler.toml` (for example to `"paused"`).
2. From `cloud/`, run `npx wrangler deploy`.
3. **Success:** `curl -s -X POST https://crate-drop.ncllc.workers.dev/v1/macs` prints `RELAY_PAUSED` (paused or off),
   or a `BAD_REQUEST` about the name (on).

Switch back the same way. A typo counts as `off`, so a mistake never leaves the relay wide open.

### Limits (built in, see contracts/relay-v1.md "Hardening")
| What | Limit | Someone over it sees |
|---|---|---|
| New Macs from one network | 5 an hour, 20 a day | "The shared relay is busy" on the Mac's pairing page |
| New Macs, everyone together | 500 a day | same |
| Pairing tries from one network | 20 per 10 minutes | "Too many tries" on the phone |
| Recordings per Mac | 200 a day | "Daily limit reached — try again tomorrow." |
| Upload per Mac | 2 GB a day | same |
| Waiting for one Mac | 500 MB | "Your Mac's inbox is full…" |
| Recordings per phone | 60 an hour | "Too many drops this hour" |
| Macs not opened for 60 days | deleted with their phones and audio | that Mac pairs again from scratch |

"Network" means the internet address, which the relay never stores: it keeps only a salted hash that changes
every day. Limits reset at midnight UTC. To change one, edit `cloud/src/util.ts` and deploy again.

### Watching it
`npx wrangler tail` shows one line per request with `status` and `mode`; many `429`s mean the limits are
working. The Cloudflare dashboard (Workers & Pages → crate-drop → Metrics) shows requests per day against the
free allowance.
