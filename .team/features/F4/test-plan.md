# F4 test plan: estimators (audio to `signals/1`)

Epic #15. Stories #16 (F4.1 tempo/downbeat estimators with synthetic fixtures), #17 (F4.2 windowed key estimator with vote and RSS bound), #18 (F4.3 warm-time budget and verified offline model fetch).
Written from the spec (§2 toolchain, §4.2 signals, §4.7 T4, T13, §6 F4) before F4 code. Author: assurance. Date 2026-12-20.

Legend. Auto: **U** = pytest unit (fast, CI), **SL** = pytest `slow` (real Beat This / Essentia / S-KEY; CI only if runtime allows), **MAC** = `mac` marker, run on the Mac (RSS, warm time), **S** = scripted by assurance.
Priority: **P0** = R1 (an estimator that emits over-confident or fabricated signals lets a wrong value go green), **P1** = R3 correctness, **P2** = polish.

## Acceptance criteria mapped to cases

| AC (§6 F4) | Cases |
|---|---|
| Synthetic LS BPM within 0.1% at 70/85/92/128/140/171.43/174 (T4) | F4-B01..B09 |
| Phase-jump fixture detected | F4-J01..J07 |
| Windowed S-KEY with vote | F4-K01..K12 |
| RSS < 2 GB (T13, `slow`/mac) | F4-P01..P03 |
| Warm <= 10 s on the Mac | F4-P04..P06 |
| Model fetch verifies sha and works with the network blocked afterwards | F4-M01..M10 |

## R1 lens for F4

F4 produces numbers, not levels, but F5 scores only what F4 gives it. Three ways F4 can cause a silent wrong-green:
1. A BPM that is biased (median-IBI grid bias +2.9%, T4), or that reports a quantized value as if exact.
2. A signal that is optimistic on garbage input (noise, silence, short audio): high `c_es`, high `sk_margin`, many hallucinated beats.
3. A null that is turned into a default (e.g. `drift=0.0` instead of null; `sk_margin=1.0` when only one window) so the green conditions pass.
Cases tagged **R1** below attack these.

## A. Synthetic fixtures (`service/golden/synthetic/make.py`)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-S01 | Generator is deterministic (seeded): two runs, identical sha256 per file | Equal | U |
| F4-S02 | Fixture set covers: click tracks at 70, 85, 92, 128, 140, 171.43, 174 BPM; 50 fps frame-quantized beat grids (T4); tempo splice (phase jump); 3/4 and 4/4 accented; static-harmony (no downbeat cue, T7 input); triad loops in key; silence; pink noise; 5 s and 25 s short clips; 90 s steady | All present with a JSON ground-truth sidecar (`true_bpm`, `true_key`, `beats`, `downbeats`) | U |
| F4-S03 | Ground truth is exact (click at `i*60/bpm + offset`); verify by onset detection on the WAV | Within 1 ms | U |
| F4-S04 | Fixtures are generated in CI, not committed (size) or committed small; document which | Consistent | S |
| F4-S05 | Fixtures generate on ubuntu with CPU-only deps and on the Mac with identical content | Same sha | S |

## B. Tempo: least-squares fit (T4), story #16

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-B01 | **T4**: frame-quantized (20 ms grid) beats at 140 BPM, 60 s | `t_bt` within 0.1% of 140 (a median-IBI implementation lands +2.9% and FAILS) | U |
| F4-B02 | Same at 171.43 BPM | within 0.1% | U |
| F4-B03 | Beats at 70, 85, 92, 128, 174 BPM (quantized and exact) | each within 0.1% | U |
| F4-B04 | Unit test of the LS function with injected beat times (no model): `t_ij = a_j + s*i`, shared slope across pieces | Exact slope recovery; 1 and 3 pieces | U |
| F4-B05 | Real Beat This on the click fixtures | `t_bt` within 0.5% (model, not fit, is the limit); recorded per tempo | SL |
| F4-B06 | Real Essentia `RhythmExtractor2013(multifeature)` on the same | `t_es` within 1%; **never** uses the quantized `bpm` output (assert via mock: the `bpm` return value is not read) | SL/U |
| F4-B07 | `t_bt` null if total beats < 8 | null, not 0, not NaN | U (R1) |
| F4-B08 | Octave behaviour on half/double-time material (a 170 BPM click with kick every 2nd beat) | `t_bt` and `t_es` recorded as the models give; the test records relation, it does not assert correctness (F5 handles octave) | SL |
| F4-B09 | Extreme tempi 40 and 220 BPM | Returns a value or null; no crash, no value outside (20, 400) | SL |
| F4-B10 | Output units: `t_bt` in BPM floats, beats in seconds relative to the segment start | Documented and tested; clip-relative mapping (`beats_clip_s`) is computed with the region offset. **Ambiguity** E1 | U |
| F4-B11 | `lsfit.period_s` and `intercept_s` consistent with `t_bt` (`60/period == t_bt`) | within 1e-9 | U |
| F4-B12 | `ibi_cv` = 1.4826*MAD/median, recorded | Exact on constructed IBIs | U |

## C. Phase jumps, drift, split rule

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-J01 | Beats with one tempo splice (120 then 135 BPM, 20 beats each) | `phase_jumps >= 1`; two pieces; shared slope used | U |
| F4-J02 | Split rule exactly `abs(ibi - med) > 0.35*med`: IBI at 0.349*med does not split, 0.351*med does | Boundary correct | U |
| F4-J03 | Pieces with < 4 beats are dropped | Dropped; count correct | U |
| F4-J04 | Missed beat (one IBI = 2x med) | Split at it (>0.35 med) and recorded as a jump (a skipped beat must not silently bias the fit) | U |
| F4-J05 | Steady 90 beats: `phase_jumps = 0` | 0 | U (R1) |
| F4-J06 | `drift`: CV of LS BPM over consecutive non-overlapping 8-beat windows; constant tempo -> ~0; 3% ramp -> > 0.02 | Correct on constructed beats | U |
| F4-J07 | `drift` null when fewer than 2 windows (< 16 beats) | null (never 0.0; R1: F5 B-G5 needs null -> yellow) | U (R1) |
| F4-J08 | Swing / shuffled eighths do not trigger spurious splits at 0.35 | `phase_jumps` 0 on a swing fixture | SL |
| F4-J09 | Real Beat This on a spliced fixture detects the jump | `phase_jumps >= 1` | SL |

## D. Downbeat

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-D01 | 4/4 fixture with accents | `spacing_mode 4`, `spacing_share >= 0.9`, `n` = bars | U/SL |
| F4-D02 | 3/4 fixture | `spacing_mode 3` | SL |
| F4-D03 | Static-harmony fixture (T7 input) | Downbeats on every beat -> `spacing_mode 1` | SL |
| F4-D04 | Map each downbeat to its nearest beat index; downbeat between beats | Nearest chosen; ties deterministic | U |
| F4-D05 | `spacing_share` = count(mode)/len(spacing) exact | Exact on constructed sets | U |
| F4-D06 | `anchor_s` = first downbeat >= 0 when green, else first beat >= 0; no beats -> null (not 0) | Correct; null on none | U (R1) |
| F4-D07 | `beats_per_bar = spacing_mode` if downbeat green else 4 | Correct | U |
| F4-D08 | Fewer than 2 downbeats: `n` correct, share defined (null or 0, not NaN) | No NaN | U |

## E. Key: S-KEY windowed + Essentia (story #17)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-K01 | Windows: 20 s window, 10 s hop; a 90 s clip -> 8 windows (floor((90-20)/10)+1) | Count exact | U |
| F4-K02 | Clip < 20 s -> exactly one window | 1 | U |
| F4-K03 | Clip exactly 20 s; 25 s; 29.9 s | 1, 2, 2 windows (hop rule), consistent | U |
| F4-K04 | Resample to 22050 Hz mono, peak-normalized | Level independent: gain x0.1 and x10 give same `sk_top` (within 1e-3) | U |
| F4-K05 | `p` = mean of window softmaxes (24); sums to 1 +/- 1e-4 | True | U |
| F4-K06 | `sk_top` = top 2 by `p`; `sk_margin = p1 - p2`; `sk_vote` = share of windows with argmax == top-1 | Exact on constructed softmaxes | U |
| F4-K07 | Single window: `sk_vote` = 1.0 by construction. R1: F5 K-G4 `vote >= 0.6` would pass trivially for short clips; the `active_s >= 30` rule must catch it. F4 records `n_windows` or the scorer can infer it. **Ambiguity** E2 | Documented | U |
| F4-K08 | **All-zero (silent) audio**: peak normalization divides by zero | No NaN/Inf; returns null key signals or a defined result; never a confident key (R1) | U (R1) |
| F4-K09 | **White/pink noise 60 s** | `sk_margin` small (< 0.08) or `sk_vote` < 0.6; assert on the fixture with real model | SL (R1) |
| F4-K10 | Triads/loops in C major, A minor, F# major, Eb minor (4 of 24) | `sk_top[0]` correct for at least 3 of 4 (loose: model accuracy is F11's concern); results recorded | SL |
| F4-K11 | Relative-key fixture (C major vs A minor ambiguity): both keys appear in `sk_top` | True | SL |
| F4-K12 | `es_key` = `KeyExtractor(profileType="edma")` -> (key, strength); `temperley` and `bgate` recorded but not scored | Fields present, scored fields only edma | U/SL |
| F4-K13 | Key names normalized to `C Db D Eb E F F# G Ab A Bb B` + mode; S-KEY's own labelling (sharps/flats) mapped | `Gb` never appears; `F#` does | U |
| F4-K14 | Key output on `es_key` failure (exception inside Essentia) | `es_key` null + logged; no crash (then F5 `MODEL_FALLBACK`) | U (R1) |
| F4-K15 | S-KEY failure (exception, OOM) | `sk_top` null + logged; no crash | U (R1) |
| F4-K16 | Vendored model weights loaded once per process (cache); second call not reloading | Counter = 1 | U |

## F. Decode and I/O (`audio/io.py`)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-I01 | Read PCM s24le 44.1/48/96 kHz stereo and mono | float32 mono, correct length after soxr | U |
| F4-I02 | Resample ratio exactness: 48000 -> 22050 duration within 1 sample | True | U |
| F4-I03 | Corrupt/truncated WAV; zero-byte file; non-audio file named .wav; AIFF/FLAC/MP3 | Typed error `UnsupportedAudio` (maps to 415 later), never a stack trace to the caller | U |
| F4-I04 | NaN / Inf samples in file | Rejected or sanitized and logged | U |
| F4-I05 | **torchaudio I/O never used**: `git grep "torchaudio.load\|torchaudio.save"` empty | Empty | U |
| F4-I06 | Very large file (180 s at 96 kHz s24) decode | < 5 s, bounded memory | MAC |
| F4-I07 | Region/segment cut (F7 owns the cut; F4 takes start/end) | Frame-exact | U |
| F4-I08 | Path with spaces / non-ASCII | OK | U |

## G. Signals assembly and contract

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-G01 | Output validates against `contracts/schemas/signals.v1.json` for every fixture | Pass | U |
| F4-G02 | Null handling: a fixture with < 8 beats gives `t_bt: null`, `drift: null`, `lsfit: null` and still validates | Pass (R1) | U |
| F4-G03 | `t_meta`, `k_meta`, `health` are NOT computed by F4 (F12 fills from meta); F4 returns them as null/neutral and the docstring says so. **Ambiguity** E3 | Documented | U |
| F4-G04 | **Determinism**: same input twice -> identical signals (float tolerance 1e-6); `torch.set_num_threads(2)`, deterministic ops | Equal. G1 snapshots depend on it | SL |
| F4-G05 | Determinism across threads count 1 vs 2 | Equal within 1e-4, or documented | SL |
| F4-G06 | `active_s` computed with 50 ms RMS frames at -50 dBFS | Matches the F7 definition (shared helper), tested on a gated fixture | U |
| F4-G07 | Estimator stamp (`beat_this`, `skey`, `essentia`, `segmenter`, `signals_schema` versions) is emitted for G1 | Present, equals pinned versions | U |
| F4-G08 | Public API typed; no global state mutation between calls | Two sequential different clips do not leak state | U |

## H. Performance and memory (story #17, #18)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-P01 | **T13**: windowed S-KEY on a 180 s buffer in a fresh child process; measure peak RSS (`resource.getrusage` / psutil) | < 2 GB | MAC (R9 safety) |
| F4-P02 | RSS the same on ubuntu CPU torch | < 2.5 GB, recorded | SL |
| F4-P03 | Un-windowed comparison (whole 180 s through S-KEY) is NOT used: assert the code path always windows | True | U |
| F4-P04 | Warm extraction (models loaded) on a 120 s segment on the Mac | <= 10 s (3 runs, median) | MAC |
| F4-P05 | Cold start (model load) time recorded | Info; flag > 30 s | MAC |
| F4-P06 | `torch.set_num_threads(2)` honoured; CPU use while another process runs | <= 2 cores | MAC |
| F4-P07 | Running while Live plays a busy set: no audible dropouts | F12 manual test; F4 only provides nice-able child | - |
| F4-P08 | Memory returns after the call (no leak over 20 sequential analyses; RSS growth < 200 MB) | True | MAC |

## I. Model fetch (`estimators/fetch.py`, `models/manifest.toml`), story #18

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-M01 | `crate-capture fetch-models` downloads `final0` and verifies sha256 from the manifest | Verified; file stored under `models/` with its name | U (mock HTTP) / S |
| F4-M02 | Wrong sha (tampered mirror) | Refuses, deletes the partial/bad file, non-zero exit, clear message; never loads it | U (R1) |
| F4-M03 | Primary URL 404/timeout -> mirror (release asset) URL used | Mirror used | U |
| F4-M04 | Both fail | Non-zero exit; service `/ready` reports `models` check failing (F6); no half-file left | U |
| F4-M05 | Truncated download (connection cut) | Not accepted (sha fails); resumed or restarted cleanly | U |
| F4-M06 | **Network blocked after fetch**: run the estimator with sockets disabled (`pytest-socket` or `unshare -n`) | Works; no call to `torch.hub`, HuggingFace or any URL at analysis time (charter: no network at analysis time) | U/SL |
| F4-M07 | Loading with `Audio2Beats(checkpoint_path=<local>)`, never a name that triggers a download | Assert via monkeypatched `torch.hub.download_url_to_file` raising | U |
| F4-M08 | Re-run when the file is already present and valid | No re-download (idempotent) | U |
| F4-M09 | File present but corrupt (bit flip) | Detected by sha check at load or by `doctor`; re-fetched | U |
| F4-M10 | Private-repo release asset as mirror needs auth in CI. **Ambiguity** E4: how does ubuntu CI fetch `final0` (token? cache?) Without it `slow` tests cannot run in CI and G5 ("synthetic fixtures with CPU torch in CI") cannot either | Settle with F11/F1 | S |
| F4-M11 | Disk full during fetch | Clean failure, partial removed | U |
| F4-M12 | Manifest is valid TOML, urls https only, sha is 64 hex | Parse test | U |

## J. Negative and robustness

| ID | Case | Expected | Auto |
|---|---|---|---|
| F4-N01 | Silence (60 s zeros) through all estimators | No exception; beats empty -> `n_beats 0`, `t_bt` null, `t_es` null or low `c_es`; key null or flagged by margin | SL (R1) |
| F4-N02 | Pink noise 60 s | `c_es` below 1.5 or `t_bt` null or `drift` > 0.02; assert at least one green-blocking signal | SL (R1) |
| F4-N03 | Beat This hallucinates beats on noise: `t_bt` present but `t_es` disagrees -> relation not `same` | Record; F5 handles | SL |
| F4-N04 | 1 s clip, 0.2 s clip | No crash; nulls | U |
| F4-N05 | Mono-in-stereo (L==R), single-channel-silent stereo (R all zero) | Handled (mono mixdown), not flagged silent | U |
| F4-N06 | DC offset / clipping at 0 dBFS square wave | No NaN | U |
| F4-N07 | Concurrent calls in two threads | Either serialized or documented unsafe | U |
| F4-N08 | Subprocess killed mid-extract | Not F4's concern (F12). F4 holds no files open | - |
| F4-N09 | Hard path: file removed between check and read | Typed error | U |

## K. Ambiguities and spec gaps

- **E1.** Coordinate frames: signals say `beats_clip_s` (clip coordinates) and `anchor_s` (clip coordinates) but F4 analyses a segment centred on the region. Who converts, and where is the region offset passed in? F4's signature is not specified.
- **E2.** Single-window `sk_vote = 1.0` is vacuous. Recommend recording `n_windows` in `signals/1` (schema addition for F0).
- **E3.** Which fields of `signals/1` F4 fills and which F12 fills (`t_meta`, `k_meta`, `health`, `downbeat.anchor_s`?). `signals.py` is listed under estimators.
- **E4.** CI access to `final0` (private repo release asset) and runtime of `slow` tests on ubuntu CPU.
- **E5.** "Warm <= 10 s" is for what length of audio (spec: 180 s buffer? 120 s segment?). Assurance uses a 120 s segment (the maximum `max_s`).
- **E6.** `ES` multi-feature `ticks` LS fit uses "the same split rule" but ticks are not beats: confirm the split threshold applies identically.
- **E7.** Behaviour when `t_bt` is null but `t_es` is present: `drift` and `lsfit` come from which estimator? (spec computes both from Beat This beats.)

## L. Counts

Unit (fast) about 62; `slow` real-model about 22; Mac-only about 8; scripted 3. Total about 95.
