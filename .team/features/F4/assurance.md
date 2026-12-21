# F4 assurance: estimators (audio to signals/1)

Date 2026-12-21. Verdict: **SHIP WITH FOLLOW-UPS**. Branch team/f4-estimators at dad58fc, merged with current main in a throwaway worktree (scratch/f4-it, main untouched).

| Check | Result | Evidence |
|---|---|---|
| Merge main into F4 | pass | clean, no conflicts |
| Fast suite, `CRATE_CI=1`, `-m "not slow and not mac"` | pass | 321 passed, 1 skipped (real-model module, needs final0) |
| Slow + mac suite, local | pass | 22 passed in 64 s (final0 reused from torch cache via sha-checked local_candidates; no download) |
| Schema: every emitted signals doc vs signals.v1.json (with optional `notes`) | pass | slow suite validates each fixture; e2e script validated 9 synthetic + 3 real docs; `notes` emitted as `[]` |
| T4 synthetic clicks 70/85/92/128/140/171.43/174 | pass | t_bt within 0.05% except octave cases below; t_es agrees |
| 171.43 double-time | observed | t_bt 85.717, t_es 85.714 (half of truth); key and downbeat correct; F5 scores bpm yellow, not green |
| 174 | observed | t_bt 87.01 (half), t_es 174.00; disagreement, F5 yellow |
| Real audio (3 GiantSteps tracks, read-only, first 90 s) | pass | 125 (t_bt 124.996, key C minor ok); 130 (129.99, F minor ok); 150 (149.92, D major ok). 4-5 s each |
| F4 -> F5 scorer (scratch merge of team/f5-scoring) | pass | `score()` ran on all 12 signals docs; results validate against result.v1.json. F5 merge conflicts only in .team/followups.md (docs) |
| Short 5 s clip | pass | scored red, not green |
| Test plan F4-S/B/J/D/K/P/M | covered by suites | cases are automated in the fast/slow/mac suites above; I did not re-execute each manual S-case |

## Concerns
- **Minor**: both estimators report half tempo on 171.43 and halftime_170 (and t_bt on 174). Octave is F5's job (B08); F5 gives yellow, so no wrong green. Owner: F5/leader to confirm yellow is intended.
- **Minor**: offline-after-fetch (F4-M) was not exercised with a real network block; the fetch reused a local copy. Owner: F4 dev, MAC check.
- **Minor**: only 3 real tracks run; accuracy on a wider set is unmeasured. Owner: leader (post-ship bench).
- **Minor**: F4 and F5 both edit .team/followups.md; trivial conflict at merge.

No blockers, no majors.
