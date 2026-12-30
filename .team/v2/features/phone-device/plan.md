# #154 Phone: device relay link + pairing page (plan)

Contract: `contracts/relay-v1.md`. Spec: `.team/v2/design/relay.md` §2–3, §7.

## Files
| File | What |
|---|---|
| `device/src/node/relay.mjs` | `createRelay({relayUrl, dir, ingest, incomingDir, ...})`: cloud.json (0600), `POST /v1/macs` on first pairing, pairing code, phones, revoke, reset; one WebSocket (hello, 30 s "ping", backoff 1 s → 60 s); drop → chunks → AES-GCM verify+decrypt per chunk into `.part` → `ingest({source:"phone"})` → ack. Exports `decryptMeta`, `decryptChunk`, `pairUrl`. |
| `device/src/node/qr.mjs` | zero-dep QR encoder: byte mode, ECC M, v1–10, all 8 masks + penalty; `qrMatrix(text, {mask?})`, `qrSvg(text)`. |
| `device/src/node/pair.mjs` | `/pair` page (GET) + `/pair/revoke`, `/pair/reset` (POST, same-origin `Origin` + per-page CSRF token + Sec-Fetch-Site). Dark/amber style from mockups. |
| `device/src/node/server.mjs` | routes `/pair*` to the pair handler with its own Origin rule (only `http://127.0.0.1:<port>`); all other paths unchanged. |
| `device/src/node/ui.mjs` | Phone row: not set up / tap Pair a phone / connected · N phones / offline (retrying) / `<name>` paired ✓ (toast 4 s). |
| `device/src/node/device.mjs` | reads `relay_url`, builds the relay, `pair` handler (`open …/pair`), Drop in acks waiting phone drops, status.phone filled. |
| `device/tools/device_patcher.py` | "Pair a phone" textbutton → `pair` → node.script. `make device`. lom.js untouched (#150). |
| `scripts/setup/relay_url.mjs`, Makefile, doctor.mjs, SETUP.md | `make setup RELAY_URL=…`, doctor `relay` check, "Phone (optional)". |

## Data flow
`{t:"drop", drop_id, n, bytes, meta}` → (already final in ledger → ack `duplicate`; held → ack `waiting`; in flight → ignore)
→ decrypt meta (aad `<id>:meta`) → check n, bytes ≤ 100 MB → for i<n: GET chunk, decrypt (iv = prefix‖u32be(i), aad `<id>:<i>:<n>`), append → rename `<id>.<ext>`
→ `ingest({drop_id, source:"phone", title, created_at, file, pos_policy:"insert_marker"})` → ack.
Auth failure → ack `failed BAD_AUDIO`. Network failure → no ack (the DO redelivers in 60 s).
Stale (> 10 min) → ingest holds it → ack `waiting`; Drop in → ingest `done` event → ack final.

## Tests (node --test, ports 47906–47908)
crypto interop (WebCrypto encrypt → relay decrypt; tamper → BAD_AUDIO), QR (RS vector, format/version bits, golden matrices
from CoreImage, round trip), fake relay: placed, duplicate, offline → reconnect, ALREADY_CONNECTED, stale → waiting →
Drop in → placed, revoke, /pair Origin + CSRF, cloud.json 0600, UI rows, setup/doctor.

## Bench
Real `relay.mjs` + fake relay + FakeLive: 30 MB drop timing; QR decoded by macOS CoreImage (CIDetector) for URL lengths 60–200.
