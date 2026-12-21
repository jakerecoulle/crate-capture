# F4 plan: estimators (audio → `signals/1`)

Branch `team/f4-estimators`. Stories #16 (tempo/downbeat), #17 (windowed key), #18 (budget + model fetch).

## Files (all F4-owned)

| File | What |
|---|---|
| `service/src/crate_capture/audio/__init__.py` | empty package marker (F7 adds `segment.py`, `cut.py` beside it) |
| `audio/io.py` | `load_audio(path, formats=WAV_ONLY) -> Audio(samples f32 mono, sr, channels, duration_s)`; `UnsupportedAudio`; `to_mono`; `resample(y, sr, target)` (soxr); `sanitize` (NaN/Inf → 0, counted); `active_seconds(y, sr)` (50 ms RMS frames > −50 dBFS); `peak` |
| `estimators/tempo.py` | pure: `split_pieces`, `ls_fit` (shared slope, one intercept per piece), `drift`, `ibi_cv`, `tempo_from_beats(beats, offset) -> TempoFit` |
| `estimators/downbeat.py` | pure: nearest-beat mapping, `spacing_mode/share`, `downbeat_green`, `anchor_s`, `beats_per_bar` |
| `estimators/keys.py` | pure: key-name normalisation (S-KEY `D# Major` → `Eb major`, Essentia `C#` → `Db`…), `window_starts(dur)`, `aggregate(probs_per_window) -> sk_top/margin/vote` |
| `estimators/beat_this.py` | `BeatThis(checkpoint: Path)`: sha-verified local `final0` only, `Audio2Beats(..., dbn=False)`; `__call__(y22k) -> (beats, downbeats)` |
| `estimators/essentia_rhythm.py` | `rhythm(y44k) -> (ticks, c_es)`; the quantized `bpm` return is discarded |
| `estimators/essentia_key.py` | `es_keys(y44k) -> {edma, temperley, bgate}`; strength ≤ 0 → null |
| `estimators/skey.py` | `SKey()`: vendored weights, model loaded once with stdout redirected to stderr (nnAudio prints); `probs(window22k) -> (24,)` |
| `estimators/signals.py` | `Models` (lazy, cached once per process, load counter), `extract_signals(y, sr, *, clip_offset_s=0, models=None, health=None, t_meta=None, k_meta=None) -> dict`; `estimator_stamp()` |
| `estimators/fetch.py` | manifest load, `ensure_model(name, models_dir)`, `verify`, `default_models_dir()`; `python -m crate_capture.estimators.fetch` (F6 wires `crate-capture fetch-models` to `main()`) |
| `service/models/manifest.toml` | `beat_this_final0`: file, sha256 `8c328b45…8331`, size, urls (JKU primary, GitHub release mirror) |
| `service/golden/synthetic/make.py` | deterministic fixture generator (WAV + JSON sidecar), `make_all(out)` + CLI |
| `service/tests/unit/estimators/**` | unit tests (fakes; no model weights) + `slow` real-model tests |

## Data flow

`samples (segment, any sr)` → mono f32, sanitize → `active_s`, `peak` → if peak == 0: all model signals null (R1).
Else: soxr → 22050 (Beat This + S-KEY) and 44100 (Essentia), decoded once.
`beats, downbeats` (segment s) → minus `clip_offset_s` → clip s (wave 1 clarification: every time is from the start of `clip.wav`; `clip_offset_s` = region start − segment start).
Tempo, downbeat, key computed by the pure modules; each model call wrapped (exception → that signal null + log, K14/K15).

## Signal rules (exact; §4.2)

- Split where `|ibi − med| > 0.35·med`; keep pieces ≥ 4 beats; `phase_jumps` = number of splitting IBIs.
- `t_bt = 60/s`, `s` from closed-form shared-slope LS; null if `n_beats < 8` or no piece kept. Never median IBI.
- `drift` = CV of per-window LS BPM over non-overlapping 8-beat windows inside kept pieces; null if < 2 windows.
- `t_es` same pipeline over Essentia `ticks`; `c_es` = its confidence.
- Downbeat: nearest beat (tie → earlier), `spacing` = diffs of unique indices, mode (tie → smaller), share; null when < 2 downbeats. Green rule duplicated from §4.4 (`n ≥ 3`, mode ∈ {3,4}, share ≥ 0.8) because `anchor_s`/`beats_per_bar` depend on it; F5 owns the level.
- `anchor_s` = first downbeat ≥ 0 (green) else first beat ≥ 0; null if none.
- S-KEY windows 20 s, hop 10 s, plus one end-aligned window if the last does not reach the end (90 s → 8, 25 s → 2, 20 s → 1). Each window peak-normalised, run alone (RSS bound). `p` = mean softmax. One window ⇒ `sk_vote = null` (clarification: `KEY_SINGLE_WINDOW`, F5 caps yellow). Extra field `sk_windows` (readers ignore unknown fields).
- `t_meta`, `k_meta`, `health`: not computed by F4; passed through from the caller (F12), neutral defaults.
- Extras (optional, unknown to schema): `ibi_cv`, `beats_clip_s`, `lsfit {period_s, intercept_s, pieces}`, `sk_windows`, `es_key_alt {temperley, bgate}`, `t_es_n`.

## Edge cases

Silence, < 1 s audio, NaN samples, single-channel-silent stereo, < 8 beats, < 2 downbeats, zero-division in normalisation, Essentia strength 0, S-KEY exception, missing/corrupt checkpoint (never falls back to a download name).

## Tests (unit, CI-safe: no weights)

LS fit: injected beats, 1 and 3 pieces exact; T4 frame-quantized 140 and 171.43 within 0.1% **and** median-IBI on the same beats off by > 0.1% (bias test); 70/85/92/128/174 exact + quantized. Split boundary 0.349/0.351, missed beat, < 4 dropped, steady 0 jumps, drift null < 16 beats, ibi_cv exact, `60/period == t_bt`. Octave case: half-time beats of a 174 click → `t_bt` 87 within 0.1% (F4 reports what it gets; no correction). Downbeat mapping/mode/share/anchor/null. Key normalisation (no `Gb`/`D#`), window counts, aggregation exact, single-window vote null. `extract_signals` with fake models: schema-valid for every path (steady, silence, few beats, model exceptions), clip offset applied, level independence of key input, no state leak, model loaded once. I/O: PCM 16/24 at 44.1/48/96 kHz, mono/stereo, corrupt/zero-byte/non-audio/FLAC rejected, NaN sanitized, non-ASCII path. Fetch: sha ok, tampered → refused and deleted, primary fail → mirror, both fail → error and no partial, idempotent, corrupt file re-fetched, manifest https + 64-hex. Generator determinism + ground-truth onsets.

`slow` (local only; loads weights): real models on synthetic fixtures (tempo accuracy, octave relation, noise/silence R1, keys), stdout stays clean, network-blocked extraction.

## Bench

`service/tests/unit/estimators/bench_f4.py` (script, not collected): fresh child process per run; per fixture `t_bt`/`t_es` error, keys; peak RSS on a 180 s buffer (`resource.getrusage`); cold load time; warm extraction on a 120 s segment (3 runs, median); optional GiantSteps key smoke (read-only, 10 tracks). Results in `bench.md`.
