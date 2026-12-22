# F3b plan: silent capture on samplette.io (R1)

**Report:** armed tab, music audible, every capture peak 0; whole 114 s ring zeros; dropped_quanta 0; second capture never reached the service.

## Measure first (bench.md)
- capture-e2e harness as is (tone fixture), headless + headed: OK.
- New fixture `/iframe`: audio in a cross-site iframe (127.0.0.1 page, localhost iframe = OOPIF). Hypothesis (c).
- `scripts/f3b-real-chrome-probe.mjs`: real samplette.io + real YouTube embed, throwaway profile, Playwright Chromium 161 and installed Google Chrome 159 (extension loaded over CDP); play-then-arm, arm-then-play, re-arm x3 (d), extension loaded after the page.

## Changes
- `public/ring-worklet.js`: `InputMeter` (emptyQuanta, silentFrames = current run of exact zeros, soundFrames, inputChannels), in every `mark`/`read` reply.
- `lib/input-guard.ts` (pure): `inputHealth(sample, sr, track, baseEmpty)`, `shouldReport`, `noInputAlert(h, audible)`.
- offscreen: 500 ms input monitor while armed → `input-health` to the background (on change, every 2 s while dead); track mute/unmute logged; `status().input`; `capture_health.input`; test hook `test-input` (empty | silent | restore).
- background: `CAPTURE_NO_INPUT` raise/resolve (red only if EMPTY_INPUT, or SILENT and Chrome reports an audible tab); `inputHealth` in storage + popup status. `arm()` gets the new stream id BEFORE stopping a capture of another tab; hotkey arm failure → red `CAPTURE_FAILED` (was a silent no-op that had already disarmed the good tab). Test hook `failNextArm`.
- popup: `Input:` diagnostics line.
- contract: optional `capture_health.input`. Service: `CAPTURE_NO_INPUT` in REASONS + docs/confidence.md; ingest reason when EMPTY_INPUT or (peak 0 and no sound since arming).
- docs: capture-notes alert table; checklist step 2 (reload tab, check Input line) and step 5 (single press is an in mark, not last 30 s).

## Tests
- unit: InputMeter, inputHealth (the user's 114 s case), shouldReport, noInputAlert, popup inputHtml, ingest_reasons, rules table.
- e2e (fail on main): iframe capture + capture_health.input; silent input while armed tab audible → red < 5 s, cleared on restore; empty input → red < 1.5 s; wrong tab armed → red, nothing playing → no alert; hotkey on uncapturable tab → red CAPTURE_FAILED and the armed tab still captures.
