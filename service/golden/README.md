# Golden set (F11)

The gate (`crate-golden eval`, `.github/workflows/golden.yml`) scores the files here with the production
scorer and `thresholds.toml`. CI never touches audio or model weights (`CRATE_CI=1`).

| File | What | Who writes it |
|---|---|---|
| `snapshots.jsonl` | One `snapshot/1` row per (clip, estimator stamp): `signals/1` + context. Sets `gold` (user captures) and `synthetic` (F4 fixtures, truth inline) | `crate-golden snapshot` (local), F17 `export` |
| `labels.csv` | Gold labels (absolute values) | F17 `export` (user verdicts resolved to values) |
| `silver.csv` | Samplette/Discogs values. Reported, never gated | F17 `export` |
| `baseline.json` | Accepted per-clip results, wrong-green list, accuracies, pinned stamp, change log, self-sha | `crate-golden accept` only |

Dataset snapshots (GiantSteps, set `secondary`) are **not** committed: they live in
`~/Dev/crate-capture-data/snapshots/` and are passed with `--secondary`. They never affect the exit code.

## Formats

**snapshots.jsonl** (`snapshot/1`): `{"schema","clip_id","set","stamp":{beat_this,skey,essentia,segmenter,signals_schema},
"context":{"clip_len_s","capture_id","audio_sha256"},"signals":{signals/1}|null,"truth":{"bpm","key",...}}`.
`signals: null` = analysis failed (scored red `ANALYSIS_FAILED`, never dropped). Gold rows never carry `truth`.
A clip may have several rows with different stamps (history, A19); the gate scores the row with the pinned
stamp, and a clip with no such row fails G1 ("regenerate snapshots"). Rows sorted, compact JSON, atomic write.

**labels.csv**: `clip_id,source,bpm_true,key_true,downbeat_ok,labeled_at`.
`source` ∈ user, audit, review, label_page, apply (gold, A15). `bpm_true` plain decimal in [20, 400].
`key_true` a key with explicit mode (`F# minor`, `Bbm`), or `none` for atonal clips (A6).
`downbeat_ok` true/false/empty (A7). `labeled_at` ISO 8601. Conflicting rows for a clip: latest wins, with a
warning. Verdict-only reviews (`double`, `relative`) are resolved to absolute values by F17 before export (A14).

**silver.csv**: `clip_id,source,bpm,key`, `source` ∈ samplette, discogs.

**baseline.json** (`baseline/1`): `stamp`, `thresholds_version`, `clips{id:{set,level,bpm_value,warp_bpm,
key_value,labelled,wrong}}`, `wrong_green[]`, `accuracy{gold,synthetic}`, `changes[]` (reasons given to
`accept --force-with-reason`), `sha256` of the rest. A sha mismatch (hand edit) is exit 2 (A10).

## Definitions

- BPM wrong if `|value/label − 1| > 2%` for `bpm.value` **or** `bpm.warp_bpm` (A3, A4). Octave = wrong.
- Key wrong unless tonic and mode equal (enharmonics equal, relative wrong).
- A clip is wrong if any labelled dimension is wrong; a green with one labelled dimension is judged on it (A5).
- SER = wrong-and-green / green on gold clips. Same audio (sha) under two ids counts once (A12).

## Gates

G1 stamp · G2 no new wrong-green, no silent removal · G3 SER ≤ 5% at ≥ 30 gold greens (and `calibrated=true`
needs ≥ 30) · G4 green fraction ≥ 0.3 at ≥ 30 gold labels · G5 no synthetic wrong-green, none missing or
unmeasured · G6 every result valid with levels · G7 (M3) strict BPM / key accuracy not > 2 points below baseline.
Exit 0 pass or provisional (warning), 1 gate failure, 2 bad input or crash.

## Commands (from `service/`)

```bash
uv run --frozen crate-golden eval                      # the gate
uv run --frozen crate-golden report                    # docs/calibration-report.md
uv run --frozen crate-golden accept [--force-with-reason "why"]
uv run --frozen python golden/synthetic/make.py /tmp/fx && \
  uv run --frozen crate-golden snapshot synthetic /tmp/fx --out golden/snapshots.jsonl   # local, real models
uv run --frozen crate-golden snapshot giantsteps ~/Dev/crate-capture-data/giantsteps_key \
  --tempo-root ~/Dev/crate-capture-data/giantsteps_tempo/<commit> \
  --out ~/Dev/crate-capture-data/snapshots/giantsteps_key.jsonl
uv run --frozen crate-golden report --secondary ~/Dev/crate-capture-data/snapshots/giantsteps_key.jsonl --calibrate
uv run --frozen python -m tests.golden.make_known_wrong   # after a stamp change (mutation corpus)
```
