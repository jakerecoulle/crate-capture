# F3b bench (macOS, the user's Mac and audio device: AudioContext 44100 Hz, outputLatency 32 ms)

All runs use throwaway profiles (`mkdtemp`); the user's Chrome profile is never touched.

## 1. Reproduction attempts: capture is NOT silent in any of them

| Run | Browser | Result |
|---|---|---|
| capture-e2e as is (`CI_AUDIO_EXACT=1 npx playwright test -g "region length\|hotkey alone\|lossless"`), headless + `HEADED=1` | Chromium 161 | pass, correlation 0.99999999, 440 Hz ± 0 |
| `/iframe` fixture: tone in a cross-site iframe (OOPIF), headless + headed | Chromium 161 | peak 0.50, emptyQuanta 0 → (c) refuted |
| `node scripts/f3b-real-chrome-probe.mjs` real samplette.io + YouTube, play then arm | Chromium 161 | peak 0.47–0.74 |
| same, `ARMFIRST=1` (arm, then play) | Chromium 161 | peak 0.19–0.22 |
| `CHANNEL=chrome` (installed Google Chrome, extension via CDP `Extensions.loadUnpacked`), headless + headed, play/arm both orders | Chrome 159.0.8154.110 | peak 0.26–0.58 |
| `CHANNEL=chrome REARM=3` (d: stale stream id on re-arm) | Chrome 159 | peak 1.0 (clamped in meta) → (d) refuted |
| `CHANNEL=chrome LOAD_AFTER=1` (page playing before the extension is installed) | Chrome 159 | peak 0.14 |

(b) "0-output AudioWorkletNode gets an empty input": refuted by every run above (emptyQuanta 0, audio present) and by the
user's own meta (`dropped_quanta 0` = the worklet input HAD channels on every quantum; they were zeros).

## 2. Evidence from the user's capture (service DB, read-only)

`~/Library/Application Support/crate-capture/state.sqlite`, capture 01a299c7 (12:05 local):
- `timeline: []` and **no `samplette` block**. The Samplette content script reports the current track on every page
  load; a capture of a samplette.io tab loaded after the extension always has the track at frame 0. So the captured
  tab was either not the samplette.io tab, or a samplette.io tab opened before the extension was loaded.
- `region.in_frame 16253` (0.37 s after arming) → armed and marked in by one ⌥⇧S press (onHotkey path).
- Only one capture ever reached the service (service.jsonl).

## 3. Guard timing (e2e, `test-results/f3/f3b-no-input.json`)

| Case | Time to red CAPTURE_NO_INPUT |
|---|---|
| input fed exact zeros while the armed tab plays | 3.6 s (rule 3 s + 0.5 s poll) |
| worklet input disconnected (EMPTY_INPUT) | < 1.5 s |
| silent tab armed, music in another tab | red, message "another tab" |
| silent tab armed, nothing audible anywhere (paused) | no alert (by design) |

## 4. Suites

- `npx vitest run`: 359 passed, 2 skipped. `npx tsc --noEmit`: clean. `npx wxt build`: ok.
- `npx playwright test` (all e2e, local): 30 passed, 6 skipped. The 5 new F3b e2e tests fail on main's code (checked by building main's extension sources with the new spec).
- service `uv run pytest -q`: 1346 passed.

## 5. Review round 1

- `npx playwright test tests/e2e/capture.spec.ts -g F3b --repeat-each 8`: 40/40 passed (the :627 race fixed, not retried).
- EMPTY_INPUT now needs a 3 s current run: red at ~3.5 s, not at 1.5 s; cleared on restore.
