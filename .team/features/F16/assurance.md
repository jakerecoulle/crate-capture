# F16 assurance: sync folder (PR #101, `team/f16-sync` @ 4937b2d, merged with main)

Date 2026-12-21. Real service (`crate-capture serve`, stub pipeline) on port 47898, temp HOME/state/library/sync_dir per scenario, `sync_retry_s = 3`. Nothing pointed at a real cloud folder. Unit tests selected by `-k sync`: 64 passed. The full suite (1402 passed) was run by the reviewer on a7e60fe and was not repeated.

**Verdict: SHIP WITH FOLLOW-UPS**

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | 10 captures sync in order, meta.json last, hashes match | PASS | backlog 0; per capture the file set equals the library's, sha256 equal for every file, meta.json is the newest file; meta.json mtimes increase in upload order |
| 2 | kill -9 mid-copy, restart | PASS | killed while `.clip.wav.<pid>.<rand>.tmp` existed and one capture dir had no meta.json (it reads as incomplete); after restart backlog 0, 5/5 captures in sync, 0 stray dotfiles, 0 duplicates, 0 hash mismatches |
| 3 | Source deleted -> SYNC_SOURCE_MISSING, stops after 3 | PASS | buffer.wav removed, restart with sync on: one error row, count 3, "gave up after 3 passes"; still 3 after a further 8 s; backlog stays 1; nothing in sync_dir |
| 4 | Unwritable root (chmod 555) | PASS | 5 captures: a single SYNC_DIR_INVALID row (count rises 1 per 3 s pass; coalesced), 1 WARNING in the log, nothing written, backlog 5 |
| 5 | Symlink under sync_dir | PASS | `sync/2026 -> outside` and `sync/2026/12 -> outside`: SYNC_DIR_INVALID, `find outside` empty. Pre-planted symlinked files `<id>/{clip,buffer,meta}` -> outside/victim: replaced as regular files, the victim is unchanged |
| 6 | Missing root | PASS | `sync_dir=<tmp>/missing/sub`: neither `missing` nor `sub` created; SYNC_DIR_INVALID shown in last_errors; backlog 2 |
| 7 | Constant captures (1 s buffer every 0.3 s, 80 s) | PASS, slow | 0 synced for the first ~60 s (the MAX_DEFER_S cap), then about 1 per 10-60 s while load continues; 2 by t=80 s; 112 of 224 synced within 8 s of the load stopping, all within seconds after. Progresses, not starved forever |
| 8 | Insert latency on vs off (15 per cell, 30 s buffers, 2 rounds) | PASS | median ms: r1 off 113.4 / present 114.5 / absent 65.7; r2 off 68.2 / present 61.9 / absent 64.6. No systematic penalty (round-1 off was a noisy outlier, other agents running); p95 likewise |

## Concerns

None blocker, none major.

- **Minor 1 (owner: F16 dev).** Under truly continuous capture (a delivery more often than every 0.5 s) copying is deferred up to 60 s per capture, so a backlog drains at about 1 capture per minute until captures pause. Real use (a capture every several seconds or slower) does not hit this. Consider letting the cap apply to the whole pass, or copying one capture per quiet gap. Defer.
- **Minor 2 (F16 dev).** SYNC_DIR_INVALID's `count` grows once per retry pass (about one per `sync_retry_s`). It is one coalesced row, as designed, but the count reads like an event total. Document it.
- **Minor 3 (F16 dev).** `SYNC_SOURCE_MISSING` attempts are in memory per process, so each restart allows 3 more passes (already noted in review.md). The capture stays in the backlog count forever, so `/status.sync_backlog` never reaches 0 once a source is deleted. A doc line is enough.
- **Minor 4 (F16 dev).** The existing review nits N1-N7 remain open (rescan loop on a locked DB, case-sensitive overlap check on APFS, etc.).

Environment notes: the scenario scripts live in the scratchpad only. The user's live service on 47823 was not touched.
