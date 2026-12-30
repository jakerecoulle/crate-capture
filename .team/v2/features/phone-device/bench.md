# #154 bench (2026-12-29, Node 24.13, macOS, M-series)

## Drop through the real device (fake relay 47906, device + lom.js on FakeLive 47907)
`node device/test/relay/bench_relay.mjs --m4a <8 s AAC .m4a> --webm <8 s libopus .webm>` (fixtures made with ffmpeg in a temp folder)

| Drop | Size | Chunks | Phone encrypt (WebCrypto) | Upload complete → ack | Ack |
|---|---|---|---|---|---|
| WAV 5 s | 1.3 MB | 2 | 2 ms | 35 ms | placed, bar 17 |
| WAV 60 s | 15.9 MB | 16 | 6 ms | 59 ms | placed |
| WAV 170 s | 45.0 MB | 43 | 18 ms | 132 ms | placed |
| m4a (afconvert) | 0.1 MB | 1 | 1 ms | 53 ms | placed |
| webm/opus (afconvert) | 0.1 MB | 1 | 0 ms | 43 ms | **failed BAD_AUDIO**: afconvert has no WebM reader → #155 |

Loopback only: real-world time is the download from Cloudflare. relay.mjs holds one 1 MiB chunk at a time.

## QR code decodes on a real reader
Pairing URLs (`https://crate-drop.ncllc.workers.dev/p#c=…&k=<43 chars>&m=…`, 93–154 bytes, versions 6–9) plus random
strings of 20–213 bytes, rendered to PNG and read by macOS CoreImage `CIDetector`: **20/20 decoded exactly**.
Unit tests also compare 5 whole matrices (v1, v2, v6, v7, v10, mask choice included) bit for bit with CoreImage's
`CIQRCodeGenerator` (`device/test/relay/qr_vectors.json`).

## Tests
`make test-device`: 116 tests pass (relay 16, QR 10, setup relay 4, plus the existing suites). Ran the relay
files 3× in a row: no flakes. Ports 47906–47908 only. No sound, never real Live.

## /pair in a real browser (Claude's browser pane, fake relay)
Page renders dark/amber like the mockups; countdown ticks under the CSP nonce. First Revoke click got **403**: with
`Referrer-Policy: no-referrer` Chrome sends `Origin: null` on a same-origin form POST. Fixed (`same-origin`) with a
test that checks the header. After the fix Revoke removed the phone and went back to /pair.

## Interop after review fixes (#170–#172), against `wrangler dev` on 47905
The reviewer's harness (real Worker + DO ↔ real device on FakeLive :47907): **73/75**. The 2 failures are expected:
- The WARP_STUCK check still asserts the old `failed retryable`. The relay now reports `placed` + `code WARP_STUCK` + the ruling 8 message, which is correct.
- The scope probe throws because Node's fetch refuses an `Upgrade` header (a harness limit). The reviewer's `extra.mjs` covers it.

`extra.mjs` race: one Mac registered; the socket's mac equals the cloud.json mac; both tabs show the same code; the phone pairs and the device counts 1 phone.
The "no `track_name` in acks" check passes. `make test-device`: 122/122.

## #173 in a real browser
Opened /pair in the browser pane with the fake relay. A fake phone claimed the code shown 6 s later. Within the next 2 s poll
the page reloaded by itself with a new code and the banner "Jo's iPhone paired ✓", and the phone appeared in the list.
