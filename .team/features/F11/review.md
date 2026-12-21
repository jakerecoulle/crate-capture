# F11 review: golden harness + gate

Reviewer: peer (team-developer). Branch `team/f11-golden` @ 5461c14. Date 2026-12-21.

**Verdict: CHANGES REQUESTED** (4 blocking, all small and F11-local).

## What I ran

| check | result |
|---|---|
| `CRATE_CI=1 uv run --frozen pytest -q tests/golden` | 126 passed, 4.4 s |
| `crate-golden eval` (committed corpus) | exit 0, PROVISIONAL, G1–G7 PASS |
| mutation run (golden.yml command) | exit **1**, `G1 PASS`, `G2 FAIL (34)`, `G3 FAIL (SER 100%)` |
| GiantSteps re-score of the 600 stored rows | key 20/299 = **6.69%** (CP 9.57%), BPM 1/244 = **0.41%** (CP 1.93%): matches bench.md |
| GiantSteps re-extract, first 12 clips, real models, into scratchpad | 12/12 identical signals, identical scored results, same stamp |
| probe script with crafted corpora (scenarios below) | 4 gate holes reproduced |

Data dir was only read; the slice went to the session scratchpad.

## Checklist from the leader

| item | status |
|---|---|
| A4 warp_bpm gated | OK: `eval.py:80-82`, both value and warp_bpm, missing = wrong; tested `test_gates.py:326` |
| A5 partial labels | judged correctly per clip, but they count as evidence: **B2** |
| A7 downbeat | wrong-green when `downbeat_ok=false` (`eval.py:161-162`); label can go stale: **S5** |
| A9 accept with wrong-greens | refused without `--force-with-reason` (`cli.py:159-165`); hard gates never acceptable (`cli.py:147`). OK |
| A10 tampering | hand edit → exit 2 (tested). Edit + recomputed sha → silent: **S1** |
| A12 duplicates | drops a labelled wrong-green: **B1**; null sha skips it: **S6** |
| A13 CI never extracts | OK: `snapshot.py:258-260` + `CRATE_CI=1` in `golden.yml:15`; import-graph test `test_cli.py:326` |
| A20 golden in ci-ok | in `needs` (`ci.yml:324`), but `ci_ok.py` lets it skip: **S3** |
| mutation test really fails | OK: exit 1 checked, `G3 FAIL` + `G1 PASS` grepped (`golden.yml:47-51`); production thresholds green 0/34 asserted in pytest (`test_cli.py:63-67`), which also guards against loosening `thresholds.toml` |

## Blocking

**B1. Dedupe (A12) can delete a labelled wrong-green and pass.** `eval.py:379-387` keeps the first id in sort
order, whatever its label; `orphans` is computed before the dedupe (`eval.py:373`), so the dropped clip's label
vanishes with only a warning.
Scenario (reproduced): `g/a` unlabelled and `g/b` labelled `A minor`, same `audio_sha256`, scorer says green
`C major`. Result: G2 PASS, 0 gold greens, exit 0. Same with two labelled ids: the kept one may be the right one.
Fix: when ids share audio, keep the labelled one; if both are labelled with different values, exit 2 (or judge
against both, either wrong = wrong). Add the test with the labelled clip sorting second.

**B2. Partial labels fill the 30-green evidence bar.** `eval.py:284-289` and `428-440` count every labelled gold
green in `n`. Reproduced: 30 greens labelled only `downbeat_ok=true` → verdict **PASS** (not provisional), SER 0%;
same with 30 BPM-only labels. The gate then reports "verified" with zero key evidence, and key is where the
real wrong-greens are (GiantSteps 6.7%). A5 says an unlabelled part never counts as correct; it is counted as
correct here, in the denominator. Fix: compute SER and the ≥30 bar per dimension (BPM greens with a BPM label,
key greens with a key label), or count only `truth.complete` greens toward `MIN_GOLD_GREENS` while still
counting any wrong part as wrong. Keep the "partial" line in the report.

**B3. The user's "about 100 labelled songs" is not enforced.** Charter 2026-12-20: "about 100 labelled songs
(≥30 gold greens) before green counts as verified". `provisional` (`eval.py:289`) only checks 30 greens and
`MIN_GOLD_LABELS = 30` (`eval.py:35`). With 30 labelled clips that are all green, verdict is PASS. Fix: add
`MIN_GOLD_LABELLED = 100` to `provisional` (and to the m1 `calibrated=true` check at `eval.py:433`); keep G4's
30 for the green-fraction gate if you want. Note it in README.

**B4. G1 cannot see estimator changes, so CI can gate stale signals.** The stamp (`snapshot.py:170-186`) is
model versions + S-KEY commit + essentia + segmenter + schema. It does not cover crate_capture's own estimator
code or the `[estimators.*]` knobs this branch moved into `thresholds.toml` (lines 42-51, whose comment says
"regenerate golden snapshots", but nothing enforces it). Scenario: someone sets `[estimators.key] window_s = 5`;
production key output changes; CI re-scores the old snapshots, G1 PASS, G5 PASS. Since CI never extracts
(A13), the stamp is the only defence. Fix (F11-local): add `"estimators": sha256 of canonical [estimators]
table + estimators/*.py` to `pinned_stamp()` and to the stamp written in `extract_file`/`extract.run`, then
re-snapshot. A source hash will make G1 fail on every F4 change until snapshots are regenerated, which is the
point.

## Should fix

**S1. Baseline tamper with a recomputed sha is silent (A10).** `labels.py:219` is a self-sha, so
`wrong_green += ["g/x"]` plus a recomputed sha passes G2 (`eval.py:421`) with no `changes` entry. Reproduced
via a baseline listing two wrong-greens: G2 PASS. In the provisional period G3 does not catch it (S2). An agent
"fixing CI" would do exactly this. Cheap invariant: every id in `wrong_green` and every removal must appear in
some `changes[].added_wrong_green` / `removed`; else exit 2. Legit `accept` (incl. `--init`) always satisfies it.

**S2. Provisional G3 ignores the wrong-green count.** `eval.py:435-436`: 5 right + 20 accepted wrong greens →
"G3 PASS (provisional ... SER 80.0%)", exit 0, the only annotation is the generic provisional warning. This is
the whole calibrating period. Suggest: `::warning::` naming each gold wrong-green while provisional, and fail
when the one-sided CP *lower* bound already exceeds 5% (e.g. 3 of 10), since that is evidence regardless of n.

**S3. `ci_ok.py` does not know `golden` must run.** `scripts/ci/ci_ok.py:13-20`: `golden` is not in
`EXPECT_KEY`, so `result == "skipped"` passes (`must_run` is false), and dropping `golden` from `needs` is not
reported as missing. Add it as always-required (and a case to `test_ci_ok.py`). Today it cannot be skipped, but
a later `if:` or path filter would turn the R1 gate off silently.

**S4. Accepted changes leave the report (A8).** `report.py:228-229` lists removals only while pending; after
`accept --force-with-reason` the reason, removed ids and forced wrong-greens live only in `baseline.json`
`changes`. Render `changes` in the report ("Accepted exceptions").

**S5. `downbeat_ok` is a verdict on an old analysis.** `eval.py:161-162` applies it to whatever the current
snapshot says. After a re-snapshot moves the downbeat, `downbeat_ok=true` still marks it right. Ask F17 to
export the judged downbeat time (or the snapshot stamp) and treat a mismatch as unlabelled-for-downbeat.
Document as an F17 interface requirement now.

**S6. A gold row with `audio_sha256: null` skips A12.** `eval.py:382`. F17's export should always carry it;
reject null sha on gold rows in `from_row` (`snapshot.py:100`).

## Nits

- `labels.py:157`: latest `labeled_at` by string sort; mixed offsets (`Z` vs `+05:00`) order wrongly. Parse
  to UTC or require `Z`.
- `eval.py:340`: stale fallback `rows[-1]` depends on file order; harmless (G1 fails anyway).
- bench.md: GiantSteps `clip` CP row and the "not yet run on GitHub" note are honest; the first CI run should
  confirm `pinned_stamp()` on Linux equals the committed stamp (essentia wheel version string).

## Good

Strict readers (exit 2, never empty), crash ≠ gate failure, secondary can never gate, G6 checks green-without-value,
deterministic report with a currency test, mutation test checks exit code and reason, and the GiantSteps numbers
reproduce bit for bit. The proposal is correctly left unapplied.

## Author response (903638b)

| item | status |
|---|---|
| B1 | fixed: worst-case copy kept (wrong-green > wrong > right > unlabelled), disagreement warned; 3 tests incl. labelled clip sorting second |
| B2 | fixed: evidence per dimension; partial labels never fill the other dimension; per-dimension SER in G3 and the report |
| B3 | fixed: verified = >= 100 labelled + >= 30 BPM-labelled greens + >= 30 key-labelled greens; else provisional, exit 0, warning + "still needed" line; m1 uses verified |
| B4 | fixed: stamp `estimators_code` = hash of estimators/**/*.py + [estimators] table + manifest; stale snapshot or baseline stamp = exit 2 STALE_SNAPSHOTS; synthetic snapshots re-extracted, known_wrong regenerated |
| S1 | fixed: every wrong_green id must trace to a `changes` entry with a reason; re-hash alone = exit 2 |
| S2 | fixed: provisional G3 fails when a CP95 lower bound > 5%; each gold wrong-green is a warning |
| S3 | fixed: `ALWAYS = ("golden",)` in ci_ok.py; skipped or missing fails; 3 cases in test_ci_ok.py |
| S4 | fixed: "Accepted exceptions" section in the report |
| S5 | documented as an F17 interface requirement (service/golden/README.md) |
| S6 | fixed: gold rows without audio_sha256 rejected |
| nit labeled_at | fixed: sorted in UTC |
| nit Linux stamp | open: first CI run must confirm pinned_stamp() on Linux |

## Re-review (6a400b4)

**Verdict: APPROVE.** Probes from the first review were re-run against the new code (scratchpad scripts, crafted
corpora through `evaluate` and `cli.main` on copies of `service/golden/`).

| check | result |
|---|---|
| `pytest -q tests/golden` | 142 passed |
| `pytest -q -m "not slow and not mac"` (service) | 864 passed |
| `scripts/ci/test_ci_ok.py` | golden skipped / failed / missing all fail ci-ok |
| mutation run | exit 1, `G1 PASS`, `G2 FAIL`, `G3 FAIL` (CP lower > 5% on clip, bpm, key) |
| committed corpus | exit 0, PROVISIONAL |

| blocker | probe | now |
|---|---|---|
| B1 | unlabelled `g/a` + labelled wrong `g/b`, same sha | wrong-green kept, G2 FAIL, warning names the dropped copy; disagreeing labels warned (`eval.py` dedupe block) |
| B2 | 120 gold greens, downbeat-only / BPM-only labels | PROVISIONAL; bpm 0/0 or key 0/0 shown per dimension |
| B3 | 30 labelled, all green | PROVISIONAL ("still needed"); 100 labelled + 40 greens → PASS |
| B4 | `[estimators.key] window_s` 20 → 5 | `estimators_code` hash changes; stale row → exit 2 `STALE_SNAPSHOTS` |
| S1 | add id to `wrong_green` + recompute sha | exit 2 (no change-log entry) |
| S2 | 20/25 accepted wrong greens, provisional | G3 FAIL (CP lower > 5%), one warning per clip |
| S3, S4, S6, nit | read in diff + tests | fixed |

### Remaining (non-blocking)

- **R1 (should fix, small).** The leader's A10 ruling said the baseline sha is checked against a *committed
  value*; the author did the change-log trace instead. That closes the wrong-green edit but not removals:
  deleting `synthetic/buffer_180_126_Gmin` from `snapshots.jsonl` and from `baseline.clips`, then re-hashing,
  exits **0** (reproduced). `test_committed_snapshots_are_synthetic_and_cover_f4_list` (`test_cli.py:105`)
  names only the 7 click clips. Gold removal needs three edits (snapshot, baseline, labels.csv, else orphan
  exit 2), so it shows in a PR diff. Cheap fix: assert every F4 fixture id is present (glob the fixture list),
  and require `baseline.clips` removals to appear in `changes[].removed`, which needs a cumulative
  `clips_ever` list in the baseline. Leader's call: either that or accept PR-diff visibility.
- **R2.** `verified` passes at exactly 5.0% SER (2/40 key). That matches the charter's "≤ 5%"; noting it only.
- **S5** is documented as an F17 interface requirement, which is fine for F11.

### Open question: stale GiantSteps snapshots

Acceptable for a local-only report, on three conditions:
1. They never reach the gate. True today: `evaluate` rejects `secondary` rows in the gated file, secondary
   never changes the exit code, and CI never passes `--secondary`.
2. The report says so. True: the warning is in `docs/calibration-report.md:115`. Make it louder by putting the
   stale stamp in the GiantSteps section header, so nobody reads 6.7% as current.
3. **Re-extract (about 30 min, local) before the leader commits any threshold proposal (option A/B).** The
   proposal is tuned on these signals. The 12-clip slice I re-extracted on the old code matched bit for bit, but
   the estimators hash has changed since, so equality is no longer proven. `calibrate` currently ignores
   `_stale` (`cli.py` `cmd_calibrate`); it should print the same warning.

## Re-review R1 (removal + re-hash exits 0): fixed
`service/golden/BASELINE.sha256` holds the sha of snapshots.jsonl, labels.csv, silver.csv and baseline.json. `eval` recomputes it and exits 2 `BASELINE_MISMATCH` on any difference; only `accept` rewrites it. ci.yml's `changes` job outputs `golden_baseline`, and ci_ok.py writes "LEADER SIGN-OFF REQUIRED" to the job summary (plus a warning) when a PR touches the file. Test: `test_removed_clip_with_rehashed_baseline_fails`.
