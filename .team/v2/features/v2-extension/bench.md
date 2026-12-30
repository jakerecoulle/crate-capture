# v2-extension bench (Dev A, #124)

The real built extension ran in headless Chromium with a temp profile and `--mute-audio`, against `tests/e2e/fake_device.mjs` on 127.0.0.1:4789x. The tab audio was a 440 Hz oscillator fed into the ring worklet only, so nothing was audible. The fake device places with 0 ms delay, so these times measure the extension alone.

## Commands
```
cd extension
npx vitest run                                              # 142 unit tests
npm run e2e                                                 # wxt build + 27 e2e (bench skipped)
BENCH=1 BENCH_SECONDS=60  npx playwright test -g @bench
BENCH=1 BENCH_SECONDS=299 npx playwright test -g @bench
```

## Results (MacBook, 2026-12-29)
| Take | WAV size | Stop → saved in outbox | Stop → device has the full body | Stop → popup shows "On track N at bar M" |
|---|---|---|---|---|
| 10 s | 2.6 MB | 32 ms | 60 ms | 482 ms |
| 60 s | 15.9 MB | 76 ms | 190 ms | 950 ms |
| 299 s (cap) | 79.1 MB | 244 ms | 792 ms | 3622 ms |

- **Accuracy:** for a 1.5 s take the device got 1.2–2.6 s (the e2e bound). For the 2 s test cap it got 2 s ± 0.15 s. The tone at mid-take was 440 Hz ± 10 Hz. The WAV is 24-bit at the AudioContext rate.
- **Stability:** the full e2e suite passed 27/27 in three runs back to back, taking about 45 s each.
- **The popup's time includes its 300 ms poll.** On the 299 s take, about 2.8 s pass between the device receiving the body and the popup showing "placed". That gap is in the service worker's handling of the response, not on the network. It is under any target, but worth a profile later (follow-up).
- **Memory (round 1, now superseded):** a 310 s Float32 ring held 109–119 MB while a tab was armed.

## Round 2: Take buffer from Record only (review M4)
| Take | WAV size | Stop → saved | Stop → received | Stop → popup placed |
|---|---|---|---|---|
| 60 s (Int16) | 10.6 MB | 29 ms | 40 ms | 663 ms |

- **Memory:** nothing is buffered while idle. A take is held as Int16 chunks and costs 2 ch × 2 B × rate per second: 52.9 MB for 5:00 at 44.1 kHz and 57.6 MB at 48 kHz, under the 60 MB target. At Stop the chunks transfer to the offscreen doc and the WAV is a Blob of header plus chunks, so the audio is never copied a second time.
- **e2e:** 32 tests pass, twice, including the contract test against Dev B's real device (`CC_DEVICE_DIR=…/device`). Without a device/ checkout, 31 pass and that test is skipped.
