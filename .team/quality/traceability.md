# Traceability matrix

Status: not designed / designed / built / tested / verified. Updated by quality lead every run.
Last updated: 2026-12-20 (design review; spec `design/implementation.md`). See `design/review-quality.md` for open gaps (B1, B2 block).

| Req | Requirement | Feature(s) | Test(s) proving it | Status |
|---|---|---|---|---|
| R1 | Every BPM/key result carries green/yellow/red confidence; yellow/red always alert (clip color + "?" name, device "Needs review", macOS notification, extension badge); silent-error rate measured on golden set and CI-gated | F5, F11, F12, F13, F9 (badge), F14 (list/audit), F2 (color/name readback), F17, F19 | G6 contract test; T1-T3, T5-T7, T10-T12; G1-G5 + mutation test in golden.yml; F13 notification tests (mock runner); F9 badge vitest (data path unspecified, B1); F2 readback color/`?`; F14 SELFTEST review list; F19 failure -> red + alert; manual 4-channel check in F20 | designed (F2 color/? readback tested on Live; gate parts not built) |
| R2 | Capture: arm tab once, hotkey marks in/out, lossless PCM WAV of region plus whole ring buffer, Samplette metadata attached | F3, F9, F10, F6, F7 | Playwright region +/-50 ms, PCM s24 header, 440 Hz +/-1 Hz, SPA survival (CI location unclear, M2); outbox-before-upload; F6 whole buffer persisted; 5-page scrape fixtures; T8/T9 | tested (F3 core: vitest 95, e2e CI set 12/12 + local lossless; manual F3-M01..M11 pending; F10 scraper: built and tested on SYNTHETIC fixtures only, vitest 259/0 fail, 5 fixture pages + p6-p9, see features/F10/quality.md; real saved pages pending (user); F9/F6/F7 not built) |
| R3 | Analysis: BPM, first downbeat, key with runner-up, fused with metadata per fusion rule | F4, F5, F7, F11, F12 | T4 LS BPM synthetic; fusion table per branch; runner-up when flagged; golden accuracy report (downbeat F-measure not measurable, M3) | designed |
| R4 | Insert via M4L: new audio track, clip loaded, track "artist - title", clip "BPM . key", colored by confidence, warped to project tempo, downbeat at beat 0 | F2, F8, F5, F6 | FakeLom op-list goldens; T12 name==warp BPM; T14, T15; SELFTEST names/color/warping/markers <=2 ms, 8 bars at 97/120, duplicate (Live required) | tested (F2 portion: Live 12.4.16 at 120, 31/0; 97 pending; F8 brain tested 194/194, Live rows L90-L95 pending) |
| R5 | Analyze-in-Live: selecting an audio clip or dropping a file shows key/BPM/confidence; Apply writes name/color/warp | F12 (/analyze), F14 | `/analyze` TestClient (same scorer); node tests Apply ops; SELFTEST select/drop/MIDI/Apply idempotent | tested (Node + FakeLom, 281 tests; Live rows 15-20 pending, see F14/quality.md) |
| R6 | Cloud copy of every capture, off the critical path, offline tolerant | F16 | Folder absent -> latency within 5%; reappears -> all copied, sha match; never writes in library | designed |
| R7 | Runs locally for $0: launchd service, unpacked extension, frozen .amxd | F15, F18, F20 | Fresh-HOME install + /ready; plist lint; kill -9 restart; frozen .amxd loads clean set; dependency audit (test not named, m11); macOS CI minutes cost (M1) | designed |
| R8 | CI on GitHub Actions: unit tests for all parts, golden-set accuracy and calibration gate | F0, F1, F11, F18 | Failing-test PR blocked (plan-dependent, m10); golden gate + mutation red; rc tag assets; nightly macOS green | designed |
| R9 | Robustness: device queues events while Node for Max down; service survives restarts; no data loss on failure | F3/F9 outbox, F6, F8, F12, F14, F19 | T15-T17; fault-injected fsync; service down 10 min; Node killed -> delivered once; I1 chaos suite; SELFTEST node-down row (add, m7) | designed (F8 portion tested: T15, restart, ack-lost, 4xx ack rule) |

## Notes
- Device-dependent proofs (R1 clip color, R4, R5, parts of R9, R7 frozen .amxd) cannot reach "verified" from CI alone; see definition-of-done.md.
- R1 and R3 cannot reach "verified" on synthetic fixtures; they need the user-labeled golden set (charter authority: user labels).
- Design review 2026-12-20: all requirements are `designed`; R1 and R2 carry blockers B1/B2 until the leader amends the spec. No requirement dropped. Deliverables 1-4 map to F0, F15/F18, F11, F1/F18.

- F11 done-check 2026-12-21: R1 gate machinery tested; R1/R3 stay below "verified" until the user labels exist (see features/F11/quality.md).

## F6 update (2026-12-21)
F6 service core: **tested** for its share of R1 (carrier paths), R2 (buffer persisted), R4 (events) and R9 (persist-before-ack, SIGKILL recovery). 1008 passed. Details: `features/F6/quality.md`. Nothing is `verified` yet.
F7 (2026-12-21, done-check PASS, `features/F7/quality.md`): segmentation + clip cut is `tested` (150 F7 tests, 867 service). R1 (F7 silent-error paths R1-1..R1-13 of the F7 test plan), R2 (clip.wav frame-exact, T8/T9) and R3 (segment feeding analysis) rows: F7 contribution tested; no row reaches verified (assurance run, F12 wiring and golden set pending).

F9 uploader + badge + popup (2026-12-21, done-check BLOCK, `features/F9/quality.md`): `tested` for its share of R1 (extension badge channel, alert conditions), R2 (outbox to upload, exactly once, in order) and R9 (service down, restart, SW killed). vitest 341, e2e 24 (CI), tsc clean. Open: R10 notification-failure test, follow-ups not logged. Nothing is `verified`.
