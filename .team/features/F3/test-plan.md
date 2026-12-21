# F3 test plan: extension capture core

Epic #11. Stories #12 (F3.1 arm, ring buffer, audible tab), #13 (F3.2 WAV encoder, sha256, meta and timeline), #14 (F3.3 durable outbox and Playwright e2e), #84 (F3.F non-Samplette tab test).
Written from the spec (§3.2 capture-meta, §6 F3, "S3 results folded in", Amendments B2, M2) and the S3 bench, before F3 code. Author: assurance. Date 2026-12-20.

Legend. Auto: **V** = vitest (+ fake-indexeddb), **E** = Playwright e2e on Chromium (`--allowlisted-extension-id`), **S** = scripted by assurance, **M** = manual on the user's Mac in branded Chrome.
Priority: **P0** = R1 / data loss, **P1** = R2 correctness, **P2** = polish.

## Acceptance criteria mapped to cases

| AC (§6 F3) | Cases |
|---|---|
| Arm by action click, and by hotkey (S3 probe confirmed hotkey alone arms) | F3-U30..U36, F3-M01..M03 |
| Tab stays audible | F3-E05, F3-M04 |
| 180 s ring | F3-U01..U10, F3-E07 |
| `Alt+Shift+S` toggle and global `Ctrl+Shift+9` | F3-U40..U46, F3-M05..M07 |
| Out with no in = last 30 s | F3-U20..U24 |
| WAV PCM s24le byte-exact header; sha256 | F3-U50..U62 |
| Meta assembled with timeline; generic `timeline` message handler stamps frames | F3-U70..U82 |
| Record written to IndexedDB before any upload | F3-U90..U99 |
| Playwright: region length +/- 50 ms, 440 Hz peak +/- 1 Hz, survives 3 SPA next-sample clicks | F3-E01..E04, F3-E08 |
| LNA result recorded | F3-E20..E23 |
| Minimal background + popup (Amendment B2) | F3-U100..U108 |
| Non-Samplette tab (story #84) | F3-E30..E33 |
| `capture-e2e` CI job on xvfb (M2) | F3-C01..C04 |

## R1 for F3: silent capture is a RED alert (S3 trap 1)

A muted tab records pure digital silence with no error. Spec: if a capture's peak is 0, or the tab is muted, raise a red alert `SILENT_CAPTURE`; the capture is never analysed. Invariants assurance will hold the build to, whichever channel design is chosen (**Ambiguity** X1):
1. Red is visible within 1 s of mark-out (badge red + popup status text naming the cause "tab is muted" / "no audio captured").
2. It never reaches analysis or Live as a normal capture (no `capture.insert` with a BPM and a green/yellow level).
3. It is never silently dropped: the WAV stays available for Download, the outbox record exists with a reason.
4. Failure of the alert itself is logged at ERROR and visible (DoD: failures of alert delivery are loud).

| ID | Case | Setup / steps | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F3-R01 | Muted by browser | Armed tab, `chrome.tabs.update(id,{muted:true})`, play, mark in/out | `SILENT_CAPTURE` red; invariants 1 to 4 | E | P0 |
| F3-R02 | Playwright default `--mute-audio` left on | Launch without `ignoreDefaultArgs:['--mute-audio']`, mark a region of a 440 Hz source | Peak 0, `SILENT_CAPTURE` fires (this is the S3 trap used as a positive test) | E | P0 |
| F3-R03 | Peak exactly 0 over the region | Feed zeros through the ring (unit) | `SILENT_CAPTURE` | V | P0 |
| F3-R04 | Peak is 1 LSB (1/8388608) | Feed a single non-zero sample | NOT `SILENT_CAPTURE` (the service decides `SILENT_INPUT` below -50 dBFS). **Ambiguity** X2: boundary of "peak is 0" | V | P1 |
| F3-R05 | Silent region, audible earlier buffer | Audio for 60 s, pause, mark the 5 s of silence | Peak measured over the REGION: red. If the spec meant the whole buffer, the test fails: **Ambiguity** X3 | V | P0 |
| F3-R06 | Tab muted mid-region | Unmute at start, mute 2 s into a 6 s region | Red (spec says "tab is muted"); acceptable alternative: yellow-level warning naming partial mute. Record behaviour | E | P0 |
| F3-R07 | Muted at arm time | Arm a muted tab | Immediate warning at arm ("tab is muted: capture will be silent"), not after 3 minutes. Nice to have; report as Minor if absent | E | P2 |
| F3-R08 | Alert persistence | Silent capture, then a good capture | Red stays visible until acknowledged or replaced by a newer capture's state; a good capture must not erase an unacknowledged red without trace (log entry). **Ambiguity** X4 | V | P1 |
| F3-R09 | Alert channel failure | `chrome.action.setBadgeText` / notifications throw | ERROR log, popup shows the failure; capture state unaffected | V | P0 |
| F3-R10 | Service never sees an analysable silent capture | After R01 with a fake service: assert what was POSTed | Either nothing POSTed (state `silent`), or POSTed with a flag the service must turn into red (F6/F12 contract). No green path | E | P0 |
| F3-R11 | Silent capture + hotkey flow | Mark in/out by hotkey, popup open | Popup lists the capture with red `SILENT_CAPTURE` and the Download WAV button | E | P1 |
| F3-R12 | `capture_health.dropped_quanta` accuracy | Fake worklet `process()` sequence with `currentFrame` gaps of 1, 3 and 0 quanta | Count equals exactly the missing quanta (feeds `CAPTURE_DROPOUTS` yellow; a silent undercount lets a gapped clip go green) | V | P0 |
| F3-R13 | `buffer_filled_s` | Mark 20 s after arming | ~20.0 (+/- 0.05), capped at 180 | V | P1 |
| F3-R14 | `playback_rate` | Source `<video>.playbackRate = 1.25` | meta `playback_rate: 1.25` (service red `PLAYBACK_RATE`), or documented as null with the gap. Who sets it: **Ambiguity** X5 | E | P1 |
| F3-R15 | Region spans a track change | Two `timeline` messages, mark across | Timeline holds both entries within the region so F7 can raise `REGION_SPANS_TRACKS` | V | P1 |
| F3-R16 | Empty timeline | No Samplette script, non-Samplette tab | `timeline: []` or one frame-0 entry; F7 turns it into `TIMELINE_MISSING` yellow. Never fabricate a track | V | P1 |

## A. Ring buffer (`lib/ring.ts` + `ring-worklet.js`), story #12

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U01 | Capacity at 44.1, 48, 96 kHz = 180 s x rate frames | Exact | V |
| F3-U02 | Write less than capacity then read last N | Correct samples, order preserved | V |
| F3-U03 | Wrap: write 200 s, read the last 30 s and the full buffer | Sample-exact vs a reference array | V |
| F3-U04 | Mark in then wrap then out, region fully inside the ring | Correct | V |
| F3-U05 | Mark in older than 180 s (overwritten) | Clamp to 180.000 s, no crash, warning recorded in meta (`buffer_clamped`, **Ambiguity** X6) | V |
| F3-U06 | Region of exactly 180 s; 180 s + 1 frame | Both saved, second clamped | V |
| F3-U07 | Empty ring read | Defined error/empty result, no exception | V |
| F3-U08 | 128-frame quanta alignment, odd sizes, 1 frame | Correct | V |
| F3-U09 | Stereo channel order and mono source | L/R not swapped; mono recorded as 1 channel or duplicated (documented) | V |
| F3-U10 | Memory: allocate once; 10 wraps, no growth | Constant | V |

## B. Mark, last-30, toggle

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U20 | In then out | Region = [in, out) frames; `marked_with` per source | V |
| F3-U21 | Out with no in | Last 30 s, `marked_with: last30` | V |
| F3-U22 | Ring holds only 12 s when `last30` pressed | Uses 12 s, records the actual length (never pads with fake silence) | V |
| F3-U23 | Third press after a completed pair | New in | V |
| F3-U24 | Press twice within 100 ms | No zero-length region; behaviour defined. **Ambiguity** X7: minimum region length (e.g. 0.5 s?). Assurance records what happens | V |
| F3-U25 | In armed but never closed for 10 minutes | Ring keeps rolling; out later clamps to 180 s (warning) | V |
| F3-U26 | Mark via popup button | `marked_with: popup` | V |

## C. Arming and hotkeys (`background.ts`), story #12

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U30 | Action click on tab T arms T | `tabCapture.getMediaStreamId` -> offscreen starts; state `armed` | V (mock chrome) |
| F3-U31 | **Hotkey alone arms** on an unarmed tab and marks in (S3 probe: 26 ms) | Armed + in, no click needed. No click fallback is built (decision log) | V + M |
| F3-U32 | Second hotkey = out | Region closed | V |
| F3-U33 | Arm an already armed tab | Idempotent, no second offscreen capture | V |
| F3-U34 | Arm on `chrome://`, Web Store, or PDF tab | Visible error ("cannot capture this page"), no exception, no stuck "armed" | V |
| F3-U35 | Arm tab B while tab A is armed | Defined policy, not two silent rings. **Ambiguity** X8 | V |
| F3-U36 | Tab closed while armed | Offscreen capture stopped, state `off`, outbox untouched | E |
| F3-U40 | Manifest commands: `mark` suggested `Alt+Shift+S` (docs and UI show ⌥⇧S on Mac), and a global command `Ctrl+Shift+9` | Present, both | V |
| F3-U41 | Global hotkey on an ARMED tab | Marks, `marked_with: global_hotkey` | V |
| F3-U42 | Global hotkey on an UNARMED tab | S3 notes global commands do not grant `tabCapture`. Expected: no arm, but a loud message (badge `!` + popup), never silent. **Ambiguity** X9 | V + M |
| F3-U43 | Shortcut conflict (Chrome refuses to bind) | Popup shows "shortcut not bound, set it at chrome://extensions/shortcuts" | M |
| F3-U44 | Docs and popup strings use ⌥⇧S not "Alt+Shift+S" for Mac users | grep passes | V |
| F3-U45 | SW restarted (idle > 30 s) while armed; hotkey pressed | SW wakes, finds offscreen alive, marks out | E (CDP stopAllWorkers) |
| F3-U46 | Browser restart | Armed state NOT restored as "armed" (no capture exists); badge OFF | E |

## D. WAV and sha256 (`lib/wav.ts`), story #13

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U50 | Header bytes for stereo 44.1 kHz 24-bit: `RIFF`, size, `WAVE`, `fmt ` 16, tag 1 (PCM, not 0xFFFE), 2 ch, rate, byte rate, block align 6, 24 bits, `data`, size | Byte-exact against a golden header; also 48 kHz, 96 kHz, mono | V |
| F3-U51 | Float to s24: 0 -> 0; +1.0 -> 8388607; -1.0 -> -8388608; 0.5; rounding; no dither | Known vectors | V |
| F3-U52 | Clipping: 1.5, -2.0, NaN, +Inf | Clamped, never wrapped; NaN -> 0 | V |
| F3-U53 | Round trip: encode then decode (`soundfile` in a scratch script, or an in-test decoder) | Max error <= 1 LSB | V / S |
| F3-U54 | 180 s stereo at 44.1 kHz | 47.6 MB +- 0.1 MB; at 48 kHz 51.8 MB; at 96 kHz 103.7 MB (still < 256 MB service limit) | V |
| F3-U55 | 0 frames; 1 frame | Valid header, data size matches | V |
| F3-U56 | Little-endian check on a non-symmetric sample | Correct byte order | V |
| F3-U57 | `sha256` of the encoded bytes equals Node `crypto` on the same bytes; matches known vectors | Equal | V |
| F3-U58 | `meta.audio.sha256`, `frames`, `channels`, `sample_rate`, `format` match the WAV actually written (service returns 422 `audio_mismatch` otherwise) | Equal | V |
| F3-U59 | Sample rate = `ctx.sampleRate`, never hard-coded 44100/48000 (S3) | Tested at 44.1, 48, 96 kHz contexts | V |
| F3-U60 | Whole ring WAV (`buffer`) and region frames consistent: `0 <= in_frame < out_frame <= frames` | Always | V |
| F3-U61 | Encode time 52 MB | < 500 ms in the offscreen doc (S3: 105 ms) | E |
| F3-U62 | Region WAV for Download: frame count == `out - in`, header valid, plays | Equal | V |

## E. Meta and timeline, story #13

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U70 | Assembled meta validates against `contracts/schemas/capture-meta.v1.json` (ajv) | Pass for: first capture, wrapped buffer, `last30`, non-Samplette tab | V |
| F3-U71 | `capture_id` is UUIDv7: version 7, variant bits, ms timestamp prefix | Pass | V |
| F3-U72 | 10 000 ids: sortable, no duplicates; within one ms strictly increasing | Pass | V |
| F3-U73 | **Audit cross-check**: `int(capture_id[-4:],16) % 5 == 0` for 20% +/- 2% of 10 000 ids (the F5 audit rule depends on random tail bits) | Pass; skewed tails break the R1 audit sampling | V |
| F3-U74 | `captured_at` RFC 3339 UTC | Pass | V |
| F3-U75 | `timeline` message handler stamps `frame` = current write position | A track message at t=10 s after arm has frame within +/- 50 ms of 10 s x rate | V + E |
| F3-U76 | Buffer wrapped: timeline frames are rebased to the emitted WAV (frame 0 = oldest retained sample); entries older than the ring collapse into one frame-0 entry holding the track playing at that point. **Ambiguity** X10: the spec does not say | V |
| F3-U77 | Timeline order and frames monotonic; duplicate same-id messages ignored | V |
| F3-U78 | Generic handler accepts a `timeline` message from any tab content script (and rejects messages from other extensions' ids) | V |
| F3-U79 | Samplette block: F10 not present; `samplette` null or `{warnings:["no_scraper"]}`; never throws on missing fields | V |
| F3-U80 | Unicode in titles round-trips | V |
| F3-U81 | `capture_health.dropped_quanta`, `buffer_filled_s` filled; `playback_rate` per X5 | V |
| F3-U82 | `client.version` equals manifest version | V |

## F. Outbox (durable), story #14

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U90 | **Record committed to IndexedDB before any upload**: instrument IDB transaction `oncomplete` and `fetch` start with timestamps | `oncomplete` strictly before the first `fetch` | V |
| F3-U91 | Blob + meta in ONE transaction. Inject a failure between the two writes | No half record (no meta without blob) | V |
| F3-U92 | `QuotaExceededError` on put | Loud: red state in popup, ERROR log; WAV still held in memory for Download until the page closes. Never swallowed | V |
| F3-U93 | Page/SW killed right after mark-out, before upload | Record present in `pending` on next start | E |
| F3-U94 | Upload service down (connection refused) | Record stays `pending`/retry-eligible, never deleted | V |
| F3-U95 | 2xx -> `done`; blob deleted 24 h later (fake timers); `pending` and `dead` never auto-deleted | V |
| F3-U96 | `uploading` older than 2 min resets to `pending` | V |
| F3-U97 | Non-retryable 4xx (400/409/413/415) -> `dead`, 5xx/422/503/507 -> retry. (Detailed retry policy is F9) | V |
| F3-U98 | 20 pending records of 50 MB (1 GB) | Stored or quota error surfaced (U92); outbox size cap is follow-up m9, noted | V |
| F3-U99 | Same capture twice (double mark callback) | One record (keyed by `capture_id`) | V |
| F3-U100 | Idempotent POST: duplicate upload gets 200 `duplicate:true` and the record goes `done` once | V (fake service) |

## G. Minimal background and popup (Amendment B2)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F3-U101 | Popup shows Arm/Disarm, state (off/armed/marked-in/…), last capture status (pending, done, dead, silent) | V (jsdom) |
| F3-U102 | **Download WAV** downloads the last REGION as a valid WAV named predictably (**Ambiguity** X11: file name, and region vs whole buffer; W1 user step 8 expects "plays your region") | E |
| F3-U103 | Popup with no capture yet | "No capture yet", Download disabled | V |
| F3-U104 | Popup opened while the SW is asleep | Wakes it, shows true state | E |
| F3-U105 | F3 does not implement badge counts, review list, settings (F9) | No file overlap: `badge.ts`, `uploader.ts`, `api.ts` absent | S |
| F3-U106 | Manifest: permissions exactly `tabCapture, offscreen, storage, alarms, downloads` (+ `activeTab`, `scripting` only if used); `host_permissions` includes `http://127.0.0.1/*` and the Samplette origin; no `<all_urls>` | Snapshot test | V |
| F3-U107 | Manifest `key` yields extension id `kgbhjcpfldnmldjocipmbjbfhdpebhef` (service `403 forbidden_origin` depends on it) | Computed id equals constant | V |
| F3-U108 | `Origin` header on the upload equals `chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef` | E |

## H. Playwright e2e (extension/tests/e2e), story #14

Launch: Chromium/Chrome for Testing, `--allowlisted-extension-id`, `ignoreDefaultArgs:['--mute-audio']`, PulseAudio null sink on CI.

| ID | Case | Expected |
|---|---|---|
| F3-E01 | Mark a 4 s region from a source tone | WAV length 4.000 s +/- 50 ms (S3: +/- 5 ms) |
| F3-E02 | Same at 30 s | +/- 50 ms |
| F3-E03 | Spectral peak of the region WAV | 440 Hz +/- 1 Hz (use a 2-channel source 440/660 and assert both) |
| F3-E04 | SNR vs source | >= 60 dB (S3 measured 80), gain 1.000 +/- 0.01, correlation > 0.999 |
| F3-E05 | Tab stays audible during capture | `<audio>` playing, tab `audible` true (headed) |
| F3-E06 | 48 kHz source on a 44.1 kHz context | Duration within budget; WAV rate = ctx rate |
| F3-E07 | 200 s mark (> ring) | WAV 180.000 s, `emptyQuanta` 0, POST of ~47.6 MB succeeds (slow, local or nightly) |
| F3-E08 | **SPA survival**: fixture page does `pushState` + swaps `<audio src>` three times ("next sample") | Capture keeps running; offscreen doc survives; one region across the navigations is gapless; three `timeline` events with frames increasing |
| F3-E09 | Full page reload while armed | State returns to `off` honestly, not "armed" with no stream |
| F3-E10 | Navigate the armed tab to another origin | Documented outcome (continues or stops), UI matches |
| F3-E11 | Two captures back to back | Two records, distinct ids, both uploaded once to a fake service |
| F3-E12 | Mark during an in-flight upload of the previous capture | No interference, ordering kept |
| F3-E13 | CDP-kill the SW while armed and during upload | Capture continues; no lost record; no duplicate upload |
| F3-E14 | Long soak 20 min, mark every 2 min | Memory flat (+/- 100 MB), `dropped_quanta` 0 (manual/nightly) |

### LNA and CORS (S3 questions)
| ID | Case | Expected |
|---|---|---|
| F3-E20 | POST 12 B from SW and 47.6 MB from offscreen to `http://127.0.0.1:<port>` with host permission | Succeeds, no prompt |
| F3-E21 | Same without `host_permissions` (`S3_NO_HOST=1` build) | Fails as CORS; test asserts it (so the manifest line cannot be removed unnoticed) |
| F3-E22 | Record result in `docs/capture-notes.md` incl. branded Chrome 159 (manual M08) | Written |
| F3-E23 | Service fake sends no CORS headers | Still works with permission |

## I. Non-Samplette tab (story #84, F3.F)

| ID | Case | Expected |
|---|---|---|
| F3-E30 | Arm on a plain fixture page (not Samplette) and mark | Capture works; meta valid; `samplette` null/warnings (X4) |
| F3-E31 | Arm on a real YouTube tab (manual) | Captures; timeline empty -> yellow later |
| F3-E32 | Content script absent: no JS errors in the console | Clean |
| F3-E33 | Page with no `<audio>`/`<video>` (silence) | `SILENT_CAPTURE` |

## J. CI and docs

| ID | Case | Expected |
|---|---|---|
| F3-C01 | `npm test`, `tsc --noEmit`, `wxt build`, `wxt zip` pass on Node 24 | Pass |
| F3-C02 | `capture-e2e` job on ubuntu-latest under `xvfb-run`, headed Chromium, `--mute-audio` off, PulseAudio null sink, on PRs touching `extension/**`. If tab capture does not work on the runner: job marked local-only and `docs/test-local.md` lists the command | One of the two outcomes is true and documented |
| F3-C03 | Deliberate failure (region 100 ms off) turns the job red | Red |
| F3-C04 | `docs/capture-notes.md` has the S3 findings: LNA, sample rate, hotkey-only arming, mute trap, 30 ms capture latency | Present |
| F3-C05 | README/`docs/capture-notes.md` tell the user ⌥⇧S alone arms (the wave-1 user step 7 says "click the action (Arm)": stale after the probe). **Ambiguity** X12 | Consistent |

## K. Manual user steps (W1 delivery steps 6 to 8) on the user's branded Chrome

| ID | Case | Expected |
|---|---|---|
| F3-M01 | `chrome://extensions` -> Load unpacked `extension/.output/chrome-mv3` | Loads, no errors, id `kgbhjcpfld...` |
| F3-M02 | On Samplette: press ⌥⇧S twice (no click) | Armed, in, out; popup shows the capture |
| F3-M03 | Popup -> Download WAV | File plays; it is the marked region; ends where the second press happened (+/- 100 ms) |
| F3-M04 | Tab audible throughout; no echo, level unchanged | Yes |
| F3-M05 | Out with no in | Last 30 s |
| F3-M06 | Global `Ctrl+Shift+9` with another app focused (armed tab) | Marks. (Chrome global shortcut registration verified) |
| F3-M07 | Mute the tab, capture | Red `SILENT_CAPTURE` shown within 1 s |
| F3-M08 | Branded Chrome 159 POST to a local fake service | Works (S3 unproven) |
| F3-M09 | Output device at 48/96 kHz (interface) | WAV rate matches; length correct |
| F3-M10 | Switch output device (Bluetooth) mid-capture | Defined behaviour; no silent wrong rate. Record |
| F3-M11 | Real Samplette across 5 next-sample clicks, DRM-free | Capture survives; no tab reload |

## L. Ambiguities and spec gaps

- **X1.** `SILENT_CAPTURE` surface: extension-only (badge/popup) or uploaded with a flag so the service makes a red insert? `capture_health` has no field for peak or muted; §4.4 system-red list names `SILENT_INPUT` but not `SILENT_CAPTURE`. "Never analysed": by whom?
- **X2.** "Peak is 0": exactly zero, or a threshold? **X3.** Region or whole buffer? **X4.** Alert lifetime.
- **X5.** Who fills `playback_rate` (F3 or F10)? If nobody, `PLAYBACK_RATE` red can never fire.
- **X6.** Warning when the in-mark scrolled out of the ring.
- **X7.** Minimum region length.
- **X8.** Policy when a second tab is armed.
- **X9.** Global hotkey on an unarmed tab.
- **X10.** Timeline and region frame rebasing after the ring wraps.
- **X11.** Download WAV: region or buffer; file name.
- **X12.** W1 step 7 text predates the hotkey-only probe.
- **X13.** The `capture-e2e` job lives in `ci.yml`, which F1 owns; who edits it?

## M. Counts

Vitest about 95; Playwright about 25; manual 11; CI/docs 5; R1 block 16 (inside the above). Total about 135.
