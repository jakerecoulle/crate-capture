# phone/ — Crate Capture PWA (relay v1)

Static PWA built to `phone/dist` and served by the cloud Worker (`contracts/relay-v1.md`).

- `make phone` → `phone/dist` · `make phone-test` → tsc + vitest + Playwright (mobile Chromium, muted, fake mic, fake relay on 127.0.0.1:47910)
- `npm run relay` runs `test/fake-relay.mjs` by hand (serves `dist/` + the phone API + `/__test/` controls).

## For the Worker
- Serve `dist/` as static assets. `/p` must serve `p.html` (same app; Cloudflare assets `html_handling: auto-trailing-slash` does this). `/share` is answered by the service worker; without it, POST `/share` may 303 to `/`.
- Send the CSP the fake relay sends (`CSP` in `test/fake-relay.mjs`): `script-src 'self'`, `style-src 'self'`, `connect-src 'self'`, no inline anything. `dist/BUILD` holds the build hash for the "PWA build …" line.
- The CSP must keep `media-src 'self' blob:` (the length check reads audio metadata from a blob URL). Camera and mic need no extra CSP, but a `Permissions-Policy` header, if you send one, must allow `camera=(self), microphone=(self)`.
- `/licenses/jsqr-LICENSE.txt` ships the jsQR licence (see `THIRD_PARTY_NOTICES.md`).
- `sw.js` and HTML: `Cache-Control: no-cache`; `assets/*` are content-hashed (immutable).

## Layout
`src/crypto.ts` (AES-256-GCM chunks + X-Meta, UUIDv7) · `src/upload.ts` (resumable PUTs) · `src/wav.ts` (decode → PCM16 WAV, rule 5) · `src/status.ts` (relay.md §3 strings) · `src/pair.ts` (QR fragment, iOS install-first rule) · `src/scanner.ts` (in-app QR scanner) · `src/db.ts` (IndexedDB) · `src/main.ts` (UI) · `public/sw.js` (shell cache + share target).
