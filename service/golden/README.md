# Golden set (F11)

The gate (`crate-golden eval`, `.github/workflows/golden.yml`) scores the files here with the production
scorer and `thresholds.toml`. CI never touches audio or model weights (`CRATE_CI=1`).

| File | What | Who writes it |
|---|---|---|
| `snapshots.jsonl` | One `snapshot/1` row per (clip, estimator stamp): `signals/1` + context. Sets `gold` (user captures) and `synthetic` (F4 fixtures, truth inline) | `crate-golden snapshot` (local), F17 `export` |
| `labels.csv` | Gold labels (absolute values) | F17 `export` (user verdicts resolved to values) |
| `silver.csv` | Samplette/Discogs values. Reported, never gated | F17 `export` |
| `BASELINE.sha256` | sha256 of the four files above, then evidence counts (`gold_labelled`, `gold_bpm_labelled`, `gold_key_labelled`, `gold_greens_bpm`, `gold_greens_key`). `eval` recomputes the sha: mismatch = exit 2 `BASELINE_MISMATCH` | `crate-golden accept` only |
| `baseline.json` | Accepted per-clip results, wrong-green list, accuracies, pinned stamp, change log, self-sha | `crate-golden accept` only |

Dataset snapshots (GiantSteps, set `secondary`) are **not** committed: they live in
`~/Dev/crate-capture-data/snapshots/` and are passed with `--secondary`. They never affect the exit code.

## Formats

**snapshots.jsonl** (`snapshot/1`): `{"schema","clip_id","set","stamp":{beat_this,skey,essentia,segmenter,signals_schema},
"context":{"clip_len_s","capture_id","audio_sha256"},"signals":{signals/1}|null,"truth":{"bpm","key",...}}`.
`signals: null` = analysis failed (scored red `ANALYSIS_FAILED`, never dropped). Gold rows never carry `truth`
and must carry `audio_sha256`. The stamp includes `estimators_code`: a hash of `estimators/**/*.py`, the
`[estimators]` table of thresholds.toml and the model manifest (ruling B4). A clip may have several rows with
different stamps (history, A19); the gate scores the row with the pinned stamp. A clip with no such row, or a
baseline with another stamp, is exit 2 `STALE_SNAPSHOTS`: CI never gates stale signals. Regenerate locally.

**labels.csv**: `clip_id,source,bpm_true,key_true,downbeat_ok,labeled_at`.
`source` ∈ user, audit, review, label_page, apply (gold, A15). `bpm_true` plain decimal in [20, 400].
`key_true` a key with explicit mode (`F# minor`, `Bbm`), or `none` for atonal clips (A6).
`downbeat_ok` true/false/empty (A7). `labeled_at` ISO 8601. Conflicting rows for a clip: latest wins, with a
warning. Verdict-only reviews (`double`, `relative`) are resolved to absolute values by F17 before export (A14).

**silver.csv**: `clip_id,source,bpm,key`, `source` ∈ samplette, discogs.

**baseline.json** (`baseline/1`): `stamp`, `thresholds_version`, `clips{id:{set,level,bpm_value,warp_bpm,
key_value,labelled,wrong}}`, `wrong_green[]`, `accuracy{gold,synthetic}`, `changes[]` (reasons given to
`accept --force-with-reason`), `sha256` of the rest. A sha mismatch (hand edit) is exit 2 (A10), and so is any
`wrong_green` id that no `changes` entry (with a reason) accepted: re-hashing a hand edit is not enough (S1).

## Definitions

- BPM wrong if `|value/label − 1| > 2%` for `bpm.value` **or** `bpm.warp_bpm` (A3, A4). Octave = wrong.
- Key wrong unless tonic and mode equal (enharmonics equal, relative wrong).
- A clip is wrong if any labelled dimension is wrong; a green with one labelled dimension is judged on it (A5).
- SER = wrong-and-green / green on gold clips, also per dimension (greens with that label only).
- Same audio (sha) under several ids counts once, keeping the worst-case copy (wrong-green > wrong > right >
  unlabelled); disagreeing labels are warned (A12, ruling B1).
- **Verified** (rulings B2, B3) needs >= 100 labelled gold songs AND >= 30 gold greens with a BPM label AND >= 30
  with a key label. A partial label never counts toward a dimension it does not cover. Below that: provisional,
  exit 0 with a warning that says what is still needed. While provisional, G3 still fails when the one-sided
  Clopper-Pearson lower bound of a wrong-green rate is above 5%, and each gold wrong-green is a warning.

## F17 interface requirements
- Export absolute values only (verdicts resolved, A14) and always the clip's `audio_sha256`.
- `downbeat_ok` is a verdict on the analysis the user saw (S5). Until the label carries the judged downbeat
  time or the snapshot stamp, a re-snapshot can move the downbeat under an old `downbeat_ok=true`. F17 should
  export the judged `anchor_s`; F11 will then treat a mismatch as unlabelled-for-downbeat.

## Gates

G1 stamp (stale = exit 2) · G2 no new wrong-green, no silent removal · G3 SER ≤ 5% per dimension once verified
(and `calibrated=true` needs verified) · G4 green fraction ≥ 0.3 at ≥ 30 gold labels · G5 no synthetic wrong-green, none missing or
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

## Base-branch check and sign-off (CI)
The PR can rewrite both the data and its own sha, so CI compares with the **base branch** copy
(`eval --base-ref origin/<base>`, read with `git show`), and counts are recomputed, never read from the PR:
- fewer labelled songs / BPM labels / key labels than the base: exit 2 `LABELS_DECREASED`, always;
- corpus sha differs from the base: exit 2 `BASELINE_CHANGED`, unless the PR carries the `golden-signoff`
  label (only repo writers, i.e. the leader, can add it); fewer gold greens likewise (`GREENS_DECREASED`);
- ci-ok fails any PR that touches `service/golden/` corpus files without that label;
- a push to main compares with `HEAD^` (`LABELS_DECREASED` only).
`crate-golden snapshot` refuses to run when `CRATE_CI=1`, `GITHUB_ACTIONS=true` or `CI=true`.
