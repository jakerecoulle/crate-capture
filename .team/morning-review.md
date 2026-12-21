# Morning review: decisions I made while you slept

Change anything here and I'll adjust. Newest first.

## Big decisions (worth a look)

| # | Decision | Why | Undo cost |
|---|---|---|---|
| 1 | **Wave 2 started**: F6 service core, F7 segmentation, F8 device brain, F11 calibration harness. F9 and F10 wait until F3 merges, because they share extension files | You said keep going | Low |
| 2 | ~55 test-plan questions answered in `.team/design/wave2-rulings.md`. Rule used: when unsure, **more alerts, never fewer** | R1 is top priority | Low, per item |
| 3 | New uncertainty codes, all 🟡 unless noted: `TRACK_BOUNDARY_NEAR` (sample within 0.25 s of a song change), `REGION_HAS_GAP` (silence inside the sample), `REGION_CLAMPED` (start fell off the 180 s buffer), `META_INCOMPLETE`, `CLIP_TOO_SHORT` (🔴 under 1 s) | Each is a way a sample could be quietly wrong | Low |
| 4 | Service down for ~3 min → 🔴 badge `SERVICE_UNREACHABLE` + one notification. Nothing is lost; uploads resume | You'd otherwise not know | Low |
| 5 | GitHub test machines can't time audio exactly (they add 60–164 ms of random delay). The exact-timing test runs only on your Mac | A test that randomly fails is worse than none | Low |
| 6 | The device rejects any clip whose name and color disagree, e.g. a 🟢 name with "?" in it | Defence in depth for R1 | Low |
| 7 | The calibration gate counts a 🟢 as wrong if the BPM is off by more than 2%, the warp BPM is off, the key is wrong, or beat 1 is wrong | Strict = trustworthy 🟢 | Medium |

## Small decisions
- Contract: the device now receives the clip length (`clip_len_s`) so it can check the last warp marker.
- Explainer doc written: "How Crate Capture works", incl. a Max for Live primer.

## Needs you (nothing urgent)
- Run the 11 manual Chrome checks for F3 (I'll make a 5-minute checklist).
- Tempo-97 listening rows in the device self-test (needs you to set Live's tempo).
