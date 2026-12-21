# F4 review: estimators (audio → `signals/1`)

Reviewer: peer developer. Branch `team/f4-estimators` @ 371e246. Date 2026-12-21.

## Verdict: **CHANGES** (two small majors; no blockers)

All six ACs are met and the bench is credible. The code is clean, pure where it should be, and R1-minded (nulls, never defaults). The two majors are cheap garbage-in guards that the test plan and the plan's own comments already promise.

## What I ran

| Run | Result |
|---|---|
| `uv run --frozen pytest -q -m "not slow and not mac"` | 304 passed, 1 skipped (real-model module, no weights), 3.2 s |
| `pytest -q -m "slow or mac" tests/unit` (final0 copied to a scratch models dir) | 20 passed, 51 s |
| Real-model probe, fresh process, 11 edge inputs (silence 48k, −100 dBFS dither, clicks 44.1k mono / 48k stereo, single click, 1.05 s, 3 s, 20.1 s, NaN-laced, DC, antiphase stereo) | all schema-valid, `json.dumps(allow_nan=False)` OK, **stdout 0 bytes** at fd level |
| Cross-process determinism (45 s tone+noise, 2 fresh processes) | byte-identical JSON |

## Checklist

| Area | Finding |
|---|---|
| signals/1 conformance | OK. Validated on every path in the unit tests and in my probe. Extras (`sk_windows`, `es_key_alt`, `t_es_n`, `estimators`, `lsfit.pieces`) are allowed by the schema. |
| Clip coordinates (wave 1) | OK. `clip_offset_s` is applied once (`signals.py:212-213`); the anchor skips negative times; tested (`test_signals.py:50`). |
| KEY_SINGLE_WINDOW | OK under 20 s (`keys.py:68`, `keys.py:101`). See m1 for 20–30 s. |
| CI never loads S-KEY | Only through the skip guard and marker. See m2. |
| LS BPM, no median | OK. The T4 bias test proves that a median implementation fails (`test_tempo.py:37`). |
| No torchaudio decoding | OK (soundfile + soxr), with a grep test (`test_audio_io.py:115`). |
| Stdout / IPC | OK in practice: nnAudio is redirected, and the probe shows an empty stdout. F4 has no subprocess of its own. See m6. |
| NaN | Never emitted. Inputs are sanitised (`io.py:55`); `c_es` is filtered; `aggregate` drops non-finite windows. |
| Memory and time | Bench: 1.24 GB peak RSS on 180 s; 3.0 s warm on 120 s; no leak over 20 runs. Holds y, y22 and y44 at once, which is fine. |
| Fetch | Solid. `.part`, sha while streaming, size cap, mirror fallback, never loads unverified. Beat This refuses a missing path, so there is no `torch.hub` fallback. |

## Findings

### Major

**M1. `t_es` has no plausibility bound, so Essentia hallucinates on near-silence.** `signals.py:215,223`, `tempo.py:121-133`.
- Repro: 200 samples of 0.9 followed by 10 s of digital zero at 44.1 kHz.
- Result: Essentia returns 122 ticks spaced 81 ms over the silence. The output is `t_es = 738.3`, `c_es = 1.63`, `t_es_n = 122`. A 10 s DC signal gives `t_es = 90.2`, `c_es = 1.20`.
- Test plan F4-B09 requires that no value fall outside (20, 400). R1 lens 2 is "optimistic signal on garbage input".
- Today F5's `SILENT_INPUT` and `active_s` gates hide this. But F11 snapshots record it, and a speech or ambient segment with a quiet tail would get a fabricated `t_es` and a non-trivial `c_es`.
- Fix: null `t_bt` and `t_es` (and their `lsfit`) when the BPM is outside [20, 400]. Optionally drop ticks that fall in frames below −50 dBFS before the fit. Add a unit test with injected ticks at 738 BPM, plus a slow test on the single-click case.

**M2. Noise-floor windows vote in S-KEY because of peak normalisation.** `signals.py:148-150` (and the gate at `signals.py:190`).
- Only digital-zero windows are skipped. A window of −100 dBFS dither is peak-normalised to full scale and votes.
- Repro: 30 s of 1e-5 Gaussian noise gives `active_s = 0` but `sk_top = F# minor 0.26`, `sk_vote = 0.5`, 2 windows, `t_es = 94.2`, `c_es = 0.14`.
- On a real segment with a quiet tail (fade-out, a gap between tracks that the segmenter did not cut), those windows add noise softmaxes to `p` and dilute or skew the vote. The code comment says "a silent window has no key; it must not vote", which holds only for exact zeros.
- Fix: skip a window when its `active_seconds(w) < 0.5 * len(w)/sr` (or its peak is below −50 dBFS). Also consider gating `run_models` on `active_s >= 1` (spec §4.1 step 5 `SILENT_INPUT`) instead of `peak > 0`. Add a unit test: 30 s of tone, then 30 s of 1e-5 noise; assert the noise windows are not passed to `FakeSKey`.

### Minor

**m1. The end-aligned tail window can be an almost exact duplicate.** `keys.py:72-73`.
- 20.1 s gives windows at 0 and 0.1 s, so the real probe shows `sk_vote = 1.0` from two 99.5%-overlapping windows. 31 s gives 0, 10 and 11.
- K-G1 (`active_s ≥ 30`) masks the 20–30 s case today. In general, though, the tail adds a near-copy vote.
- Suggestion: add the tail only if it uncovers at least `hop_s/2` of new audio. Alternatively, treat `n_windows == 2` with overlap > 50% as `vote = null`.

**m2. The S-KEY CI guard rests on the checkpoint skip only.** `test_real_models.py:28-29`.
- `addopts` has no `-m "not slow"` (`pyproject.toml:77`), so a plain `pytest` on any runner that has a cached `final0` loads the non-commercial S-KEY weights.
- Suggestion: add `if os.environ.get("CI") and not os.environ.get("CRATE_CAPTURE_ALLOW_SKEY"): skip`, so the clarification is enforced in code and not by convention. The weekly macOS job can opt in explicitly, if the leader allows it there.

**m3. The determinism test is in-process only.** `test_real_models.py:119-124`. G1 snapshots need cross-process stability. I checked that by hand (identical), but nothing guards it. Suggestion: run the `_CHILD` pattern twice and compare the JSON.

**m4. The S-KEY window and hop are hard-coded.** `keys.py:23-24`. The design puts them in `thresholds.toml [key] window_s/hop_s`, so a threshold change would silently not apply. Either read them from `thresholds.toml` or add a test that asserts they equal the toml values (the same applies to `downbeat.py:17-19`).

**m5. Integer PCM arrays are not rejected.** `signals.py:187`, `io.py:52`. `to_mono` casts int16 or int32 to float without scaling. `active_s` then becomes the whole duration and Beat This gets ±32767 input. Suggestion: raise unless the dtype is floating, or scale by `np.iinfo`.

**m6. `redirect_stdout` is Python-level and process-global.** `signals.py:84`, `skey.py:39`. C-level writes (Essentia's C++ logger, if `warningActive`) bypass it, and other threads' prints are diverted while it is active. The probe showed no leak, so this is documentation: say "stdout is never IPC" in the F12 handoff and do not rely on the redirect.

**m7. `anchor_s` has no upper bound.** `downbeat.py:75-77`. F4 does not know the clip length. With a very short region and no downbeat or beat inside it, the anchor can land after the clip end. Suggestion: an optional `clip_duration_s` argument, with null when the anchor falls past it.

**m8. Antiphase stereo becomes silence.** `io.py:49`. The L+R mean cancels to zero, so the clip gets `SILENT_INPUT`. This is rare (phase-inverted channel bugs), so note it only. Picking the louder channel when the mean is far below the per-channel RMS would fix it.

**m9. The fetch `.part` name is fixed.** `fetch.py:160`. Two concurrent `fetch-models` runs truncate each other's part file. The sha check prevents a bad file, but both can fail. Use `tempfile.NamedTemporaryFile(dir=target.parent)`.

## Tests prove real behaviour?

Mostly yes. The best ones:
- T4: the median implementation fails while the LS fit passes.
- The split boundary at 0.349/0.351.
- Silence calls no model (the fakes raise).
- Per-window peak normalisation is checked on the actual window arrays.
- The fetch failure matrix.
- Stdout cleanliness in a fresh, network-blocked process.

Gaps: M1, M2, m3. `test_k16` monkeypatches `_models`, so the real load path is only covered by the slow tests. That is acceptable.

## For the leader (agree with bench.md)

The 171.43 and 174 octave cases and pink-noise S-KEY margin 0.14 / vote 0.6 are real and belong to F5/F11, not F4.

## Author response (2026-12-21)

| Finding | Status |
|---|---|
| M1 t_es bound | **Fixed.** `tempo_signals` nulls any fit outside `[bpm_min, bpm_max]` = [20, 400] (`estimators/params.py`, overridable from `thresholds.toml [bpm]`). It sets `implausible`, which drops `lsfit` and `drift`. `c_es` is nulled with an implausible `t_es`. New `signals.notes` (UPPER_SNAKE): `T_ES_IMPLAUSIBLE` / `T_BT_IMPLAUSIBLE`, so F5 treats the value as missing. Tests: bound edges (19/20/400/738.3), injected 738 BPM ticks, and **the real-Essentia single-click-then-silence repro** (122 ticks → `t_es` null + note; CI-safe, no S-KEY). |
| M2 near-silent windows | **Fixed.** A window votes only if ≥ `window_min_active` (0.5, `thresholds.toml [key]`) of its 50 ms frames are above −50 dBFS. Tests: 30 s tone + 30 s 1e-5 noise → 3 windows vote, not 5; all-noise → no key. `run_models` stays on `peak > 0` (F5 owns `SILENT_INPUT`; the window gate already removes the key side). |
| m1 tail duplicate | **Fixed.** The tail window is added only if it uncovers ≥ hop/2 of new audio (20.1 s → 1, 31 s → 2). |
| m2 CI guard | **Fixed** per followups F1 m4. Vendored `load_checkpoint` raises when `CRATE_CI=1` (patch P2 in `vendor/skey/PATCHES.md`), with a test. F1 still has to set `CRATE_CI=1` in the CI job. |
| m3 cross-process determinism | **Fixed.** A slow test runs 2 child processes and compares the JSON byte for byte. |
| m4 hard-coded window/hop | **Fixed.** Read through `params.py` (toml overrides, defaults tested against the spec). The downbeat constants are still duplicated (F5 owns the rule). |
| m5 integer PCM | **Fixed.** Signed ints are scaled by `iinfo`; non-numeric input raises. |
| m9 fetch `.part` | **Fixed.** `mkstemp` gives a unique part per attempt. |
| m6 stdout | Agreed, doc only: F12 must not use stdout for IPC (C-level writes bypass the redirect). |
| m7 anchor past clip end, m8 antiphase | Deferred. F12/F5 know the clip length; antiphase is rare. Both are noted for follow-ups. |

## Re-review (2026-12-21, head 572eacd)

**Verdict: APPROVE**

| Item | Check | Result |
|---|---|---|
| M1 t_es bound | `tempo_signals` nulls fits outside [20, 400] and drops lsfit/drift. `c_es` is nulled with it. Tests: bound edges, injected 738 BPM, and the **real-Essentia click+silence repro** (asserts `t_es_n >= 8` then `t_es` null). | Fixed |
| M2 quiet windows | Gate `active_seconds(w) >= 0.5 * window` before peak-normalising. Tests: tone+noise gives 3 calls, not 5 (asserted on the fake's real call list). All-noise gives no S-KEY call and null key. | Fixed |
| Note format | `T_ES_IMPLAUSIBLE` / `T_BT_IMPLAUSIBLE` match the `^[A-Z][A-Z0-9_]+$` reason pattern in common/1. | OK |
| F5 on null t_es | `team/f5-scoring` `fuse_bpm` / `rules.py` already branch on `t_es is None` (MODEL_FALLBACK, NO_BEATS). It reads `sig[...]` by key and ignores `notes`. No crash. | OK |
| CRATE_CI guard | The only `torch.load` is in vendored `load_checkpoint`. Both callers (`estimators/skey.py` and upstream `detect_key`) go through it, so the guard covers every load path. Test present. Fast suite under `CRATE_CI=1`: 321 passed. Main 9f6d5e3 sets it in ci.yml; that commit is not on this branch yet, so the leader's merge picks it up. | OK |
| Suite | `pytest -m "not slow and not mac"`: 321 passed, 1 skipped. ruff check and format are clean. | OK |

Follow-ups, none blocking:
- **f1. `notes` is not in `contracts/schemas/signals.v1.json`.** It validates only because `additionalProperties` is unset, so nothing enforces UPPER_SNAKE. F0 or the leader should add `"notes": {"$ref": "common.v1.json#/$defs/reasons"}`.
- **f2. The thresholds.toml override cannot be used as things stand.** F4's `params.py` reads `[bpm] bpm_min/bpm_max` and `[key] window_s/hop_s/window_min_active` from F5's `thresholds.toml`. But F5's loader raises on unknown keys (`scoring/thresholds.py:123`), so adding them there would break F5. Either F5 declares these keys in its schema, or F4 drops the override claim. Defaults are correct today.
- m7 and m8 stay deferred, as agreed.
