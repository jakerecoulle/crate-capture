# Leader handoff (paused 2026-12-21, low usage)

Resume: start a session in /Users/me/Dev/crate-capture, read this file, then .team/status.md.

| Feature | PR | State | Next step |
|---|---|---|---|
| F3b Chrome capture | #108 | All gates passed. Merge done locally but `make test` FAILED afterwards (cause not yet read). Parked on branch `leader/f3b-merge-pending` | Run `make test` on that branch and find the failure. The F12 reviewer says f6 c03 also fails on clean main, so check main first. Fix, merge, close #109, rebuild CrateCapture-Chrome, send the user the 4-step retest |
| F17 labelling | #103 | Review APPROVE, quality PASS (leader), assurance SHIP | ci-ok had NOT reported on db89e66 after 30 min (the wait timed out). Check `gh pr checks 103` and re-trigger CI if needed. Then run make test, merge, close #62–65. Then F17c: rate-based red alert (followups.md) |
| F12 analysis | #107 | Review APPROVE (2331c68) | Quality, then assurance, then merge |
| F14 Live UI | #104 | Takeover fixed (ba463ab): 42–70 ms, crash 25 s | Re-run assurance scenario 5, then the leader's Live run (new empty sets only; checklist in F14/quality.md; check track colour) |
| F15 installer | #106 | Doctor false-OK majors and docs split in progress | Read F15/handoff.md, re-run assurance on the doctor checks, quality re-check, merge. T60 only with the user's OK |
| F10b Samplette reader | #105 | Snapshot watcher done; boundary backdate and mismatch-to-🟡 in progress | Read F10b/handoff.md, reviewer re-review, then merge |
| F18a library bench | #112 (CI green) | Sample of 300 tracks: key 🟢 suspected wrong 9.4% (95% CI 4.4–17%), BPM 🟢 0/223. Full run was finishing (PID 14557, nice 10, resumes from cache) | Write bench.md from the full summary, then review, quality, assurance. Also needed: an F17 importer for label_queue.json (a new story) |

Open user decisions: none. Decided today: wait for labels; ~10% wrong-green allowed; rekordbox and Dropbox read-only OK.
Rules: no sound on the user's Mac; never use port 47823 in tests; never touch the Ableton folders.

## Pause 2026-12-22 (user making music)
- Dev agent a9b3dbe stopped mid-M1b, worktree .claude/worktrees/agent-a9b3dbe49f410f8c4 (uncommitted work possible).
- M1b scope (user): trim head/tail silence; no warp/crop/loop; name = BPM only (fix "132 BPM ?" space); track name = clip name;
  insert into ARRANGEMENT at playhead (snap down to bar) via Track.create_audio_clip; grid-fit + session-slot behind flags (off).
- Service still running on main (old behaviour: session slot + grid crop).
