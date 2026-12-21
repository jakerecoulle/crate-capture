# Critique: robustness lens

Author: architect (robustness). Round 2.

Read: `draft-pragmatist.md`, `draft-skeptic.md`, `spike-deps.md`, and the decision log in `charter.md` (contracts/ accepted; octave and relative agreement are never green; metadata can lower confidence but never raise it to green alone; buffer is 180 s; hotkey is Alt+Shift+S toggle; gate is ≤ 5 % with ≥ 30 greens; no data loss means the service persists audio and metadata before it acks).

All three drafts agree on the backbone:
- a durable SQLite outbox in the service, with replay by cursor;
- separate estimators from a pure scorer;
- a thin device executor;
- no npm deps in the device;
- `essentia==2.1b6.dev1389` on py3.12;
- an LOM spike first.

The disagreements are below. Each item says who is right and why.

---

## 1. draft-pragmatist

### What it gets right that I missed (stealing)

1. **HTTP long-poll instead of WebSocket** (`GET /v1/events?after=&timeout=25` + `POST /ack`). I concede this on robustness grounds, not only simplicity:
   - Every request is stateless.
   - There is no ping/pong.
   - There is no half-open-socket detection to get wrong.
   - Reconnect is just "the next request".
   - It survives a service restart mid-wait without special handling.
   - Latency (< 100 ms after insert) is fine for this use.

   My cursor, lease and stale-inbox semantics carry over unchanged as query params (`instance=`, `role=`).
2. **`segment_start_frame` from track-change detection** (its Risk 4). I missed the multi-song ring buffer entirely. With the 180 s buffer this happens on most captures. The skeptic's A1 is the fuller version (see §2).
3. **Origin check instead of my custom-header preflight trick.** Rejecting any request whose `Origin` is present and not `chrome-extension://…` is simpler. It doesn't depend on CORS preflight behaviour, and it blocks web-page POSTs, which always send `Origin`. I'm adopting it, pinned to our extension ID instead of `*`.
4. **Device on the Master track of the default set template.** Concrete, and avoids the "device not loaded" class of failure.
5. **Alert failures are recorded on the capture** (`alert_errors`), never swallowed. That is good R1 hygiene.

### Failure scenarios

| # | Scenario | What happens | Severity |
|---|---|---|---|
| P1 | Live crashes (or Node is killed) after `create_audio_clip`, before `device-cursor.json` is written | The event replays and a **second track** is inserted. The draft "accepts" this. | Major. A user-visible duplicate in exactly the situations (crash) where trust matters. The fix is cheap: the executor scans `clip_slots 0 clip file_path` for `clip_path` before inserting (all three of us know `file_path` is readable). |
| P2 | The cursor file is lost (reinstall, new Mac user, deleted App Support), or the device is first dropped into a new template | `after=0` → **every capture ever made** is inserted into the open set. | Major. The cursor must be **server-side** (advanced by acks), and events older than N minutes must go to an Inbox instead of auto-inserting. |
| P3 | The device is in two places: the default template plus an old set that also has it, or two tracks of the same set | Both pollers insert the same event. The `file_path` dedupe catches same-set duplicates only. | Major. It needs a single-inserter lease (skeptic A8 agrees). |
| P4 | A poison file: an essentia native segfault, or an OOM on a long `/analyze` file (skeptic E3: S-KEY ≈ 5 GB unwindowed on 3 min) | The analysis runs in a **worker thread** inside the API process, so the whole service dies. launchd restarts it, startup recovery re-runs the same job, and it dies again. The result is a crash loop with **no attempt counter**, so the service never comes back and every later capture sits queued. | **Blocker** for R9. Fix: run analysis in a subprocess (crash isolation) and increment `attempts` **before** running. After 3 attempts the job fails and a red event is still inserted. |
| P5 | `/v1/analyze` is synchronous and shares the single worker with capture jobs | Clicking a clip while two captures are queued means waiting up to 3 × analysis time, or getting `503 analyzer_busy`. A 4-min file can take 30 s or more. | Minor/major. Make it async (202 + result on the event channel, or a poll). Give `/analyze` its own lower-priority queue slot. Window S-KEY. |
| P6 | The service is down, the user captures, then closes the tab or restarts Chrome | The retry queue lives in the **offscreen doc**: "retry every 30 s and on startup". The offscreen doc only starts on Arm, so queued captures wait until the user arms again, maybe days later, and are invisible meanwhile. | Major for I1. The SW must own retries via `chrome.alarms`, reading the outbox from IndexedDB. The badge must show the pending count. |
| P7 | Analysis takes longer than 90 s (queue backlog, first-run model warm-up) | Badge polling gives up after 90 s and shows `ERR`. The real yellow/red result arrives later, and **the extension never shows it**. | Minor. Poll the needs-review list on an alarm, not per upload. |
| P8 | `["clear_warp_markers"]` op | **There is no `clear_warp_markers` in the LOM**: the Clip docs list `add_warp_marker` / `remove_warp_marker(beat_time)` only. It must be emulated by reading `warp_markers` and removing each one. This matters because "Auto-Warp Long Samples" may pre-populate markers (skeptic S1). | Minor, but it would fail on day 1 of F2. |
| P9 | Install runs from `<repo>/service/.venv`; rollback = `git checkout vPREV && make install` | The running service executes the **developer working tree**. With agents working in worktrees and branches, a `git checkout` or `uv sync` in the repo swaps the venv under a live process. Rollback mutates the working tree, and a dirty tree blocks it. | Major for operability. Use versioned release dirs + a `current` symlink (skeptic and I agree), and keep the repo for development only. |
| P10 | BPM = `60/median(diff(beats))` | Skeptic E5: Beat This frames are 20 ms, so median IBI is biased by about −1.2 % at 92 BPM. That eats most of the 2 % agree tolerance and can turn a correct estimate into "wrong" or "disagree". My draft has the same bug. | Major for R1/R3. Use an LS fit of beat time vs index (spike-deps and the skeptic both verified this). |
| P11 | K4 margin thresholds 0.15 / 0.05 | On real music S-KEY's top-1 is around 0.27 vs 0.18 (margin 0.09: correct, but yellow under this rule). On synthetic audio it is around 0.8. Effectively every real capture is yellow on key, so the user learns to ignore yellow. | Major for R1 in practice. The gate also needs a **green-coverage floor** (the skeptic and I both have one; the pragmatist doesn't). |
| P12 | Capture with no "in" marked | It defaults to the "last 30 s". That's fine. | — |

### What I'd change

- Keep long-poll.
- Add a server-side cursor, a lease, a stale-event Inbox and `file_path` dedupe.
- Run analysis in a subprocess with attempts-before-run.
- Make `/analyze` async.
- Move retries to the SW with alarms.
- Use the LS-fit BPM.
- Use release dirs.
- Add a green floor to the gate.

---

## 2. draft-skeptic

### What it gets right that I missed (stealing)

1. **A1 timeline map + contiguous same-video segment.** This is the strongest idea in any draft. With a 180 s buffer, Samplette skipping and scrubbing make multi-song or seek-polluted analysis the *most likely* silent-error source, and neither I nor the pragmatist had a full answer.
2. **E3 memory: S-KEY ≈ 5 GB on 3 min unwindowed.** This is a robustness finding I didn't measure. It changes the service design: windowed S-KEY, sequential estimators, an RSS budget in acceptance criteria. Running next to Live makes it critical.
3. **E5 LS-fit BPM.** Adopted (see P10).
4. **Per-clip regression gate against `baseline.json`.** This is meaningful at any n, deterministic, and reviewable in the PR diff. It is better than a rate gate alone at n = 50. I'm adding it to my gate, next to the charter's ≤ 5 % rate and my green floor.
5. **Clopper–Pearson upper bound reported.** An honest number.
6. **Green audits + review → labels.** My draft had only the corrections loop. Random green audits are the only way to measure silent errors in the wild.
7. **Downbeat sanity as mode of downbeat spacing ∈ {3, 4} with share ≥ 0.8.** This is better than my `downbeat_ratio`. It also handles 3/4.
8. **Vendor S-KEY.** For robustness this is better than my git dependency: `uv sync` no longer depends on GitHub being up, and it removes the over-pins.
9. **Upload from the offscreen doc directly** (never push about 35 MB through `runtime.sendMessage`). My draft had the SW upload from IndexedDB, which also avoids the message-size problem, but the skeptic's point stands for the first attempt.
10. **The service accepts schema vN and vN−1,** so parts can upgrade independently.
11. **The `AUDIO_PLAYBACK` reason warning (E14),** and global `Ctrl+Shift+digit` commands so the user can mark while Live is in front.

### Failure scenarios

| # | Scenario | What happens | Severity |
|---|---|---|---|
| S1 | Service down (or Chrome restarts, or the offscreen doc is closed by disarm or tab close) while captures are pending | F7: "retry with backoff to **IndexedDB-free memory queue (≤ 3 pending)**". A Chrome restart, renderer crash or disarm **loses every pending capture**, and a 4th capture during a 5-min outage is dropped. | **Blocker** for I1 / the spirit of R9. The charter decision defines "no data loss" from the moment the service acks. But a capture the user marked and lost before that is the same failure from the user's chair. Use an IndexedDB outbox with `unlimitedStorage`, retries owned by the SW, and a dead-letter with "Download WAV". |
| S2 | The `ytframe` content script fails to attach: `youtube-nocookie.com` embed, a sandboxed iframe, Samplette switches player, or a frame inside an `about:blank` wrapper | With no timeline, segment selection is either "the whole buffer" (A1 returns) or nothing. Since the extension uploads **only the segment**, the rest of the buffer is gone for good, so later re-analysis with a fixed segmenter is impossible. | Major. R2 explicitly asks for "the whole ring buffer" too. Upload the **whole buffer + the timeline map**, and let the service choose the segment. Mark `TIMELINE_MISSING` (≥ yellow) when the map is empty. Disk cost is about 35 MB per capture at 24-bit, acceptable. |
| S3 | Self-hosted runner on the user's Mac for `golden.yml` | Any workflow change in a PR (and agents author PRs) runs as the user on the music machine. It is a persistent background service competing with Live for CPU during a session, and it needs user permission (the charter's "Ask the user" list). | Major (security/ops). Run the CI gate on **committed signal snapshots + baseline** (pure scorer, ubuntu, about 1 s). Do full re-extraction locally via `make golden`, with the result committed as a snapshot diff. The per-clip regression gate works identically on snapshots. |
| S4 | Downbeat yellow "does not color the clip" | An unreliable downbeat anchors beat 0 a beat off, so the warp is **audibly wrong while the clip is green**. That is a silent error in R4's output, even if R1's wording says BPM/key. | Major. A downbeat reason must at least add a `?` marker (e.g. `85 BPM · D min ⟂?`) and put the clip in Needs review. Recommendation: it makes the clip yellow. |
| S5 | WS cursor "persisted in `pattr` or a file" | `pattr` is per Live set. Opening last week's set replays everything since its cursor **into that set**. `file_path` dedupe can't help, because those clips were never in that set. | Major. Same fix as P2: server-side cursor + stale → Inbox. |
| S6 | "Ship 2: system can't emit green yet" until ≥ 50 user labels | Every capture alerts for an open-ended period (labeling depends on the user's time). This is the alarm fatigue that A6 itself warns about, and it trains the user to ignore yellow before green even exists. The charter decision lets R1 reach "tested" on synthetic fixtures with a 0 wrong-but-green gate. | Medium. Make it a config switch (`max_level_until_verified`). The leader asks the user whether they want provisional greens. My default: allow green with a "provisional" marker in the device until labels exist. |
| S7 | Fusion: "Value reported: `bpm_A`" even when metadata is octave-related | This **contradicts the design-doc fusion rule** ("agrees → use Samplette value"). The decision log changed the *level* (octave is never green), not the *value*. The argument (A3: metadata is often itself an algorithm) is good, but it is a charter change and must be logged explicitly, not adopted inside a draft. | Process: leader decision needed. My vote: keep the charter value rule, because the level is yellow anyway and the runner-up is shown. |
| S8 | Release-blocking `golden.yml` "on tags" on the self-hosted runner | Tagging while the Mac is asleep or offline blocks the release indefinitely. | Minor (goes away with S3's fix). |
| S9 | `"failed"` acks retried 3 times by resend | If the failure is deterministic (bad path after the library moved, a Live dialog open), there are 3 identical attempts, then failed. That's fine, but the draft doesn't say the clip is still visible or flagged. | Minor. Follow my `INSERT_FAILED` → red + notification + `/redeliver`. |
| S10 | Rolling back after a model/vendor change | `baseline.json` was produced by the new analyzer, so the rollback commit's gate compares against a different baseline. | Minor. Version-stamp snapshots and the baseline with `analyzer_version`, and fail loudly on mismatch (my F10 does this). |

### What I'd change

- Keep A1, but upload the whole buffer + timeline and choose the segment server-side.
- Use a durable IndexedDB outbox, not memory.
- Run the CI gate on committed snapshots, not a self-hosted runner.
- A downbeat flag affects the clip.
- Make "no green until labels" a user-facing setting, not the default rollout.
- Take the value-rule change to the leader explicitly.

---

## 3. spike-deps

Solid and reproducible. I rely on it. Two points:

1. **Torch: latest + `override-dependencies` vs S-KEY's tested pins.** The pragmatist, the skeptic and I all lean to **torch 2.7.x pinned**. With S-KEY vendored (skeptic), the overrides become irrelevant, and we can move torch on our own schedule behind the golden gate.
2. **"Raw model scores are overconfident"** (Beat This activation 0.995 at half tempo) should be in `docs/confidence.md` as the reason the design forbids raw model scores as green evidence. Missing: no RSS numbers. The skeptic's E3 (≈ 5 GB) fills that gap and should be folded in.

---

## 4. Cross-cutting gaps (no draft covers them fully)

1. **Analysis vs Live's audio thread.** Only the skeptic and I mention thread limits. Nobody measures dropouts. Every analysis feature's acceptance should include: "run 3 analyses while Live plays a 32-track set at 128 samples buffer; 0 dropouts in Live's CPU meter / no audible clicks" (manual, recorded).
2. **Auto-Warp Long Samples preference.** `create_audio_clip` may come back already warped with auto markers. The executor must read `warp_markers` first and remove them (`remove_warp_marker` per `beat_time`) before adding ours. Put this in the F16/F2/S1 spike checklist.
3. **Library path stability.** The skeptic's A16 is right: Live references files in place. The library must never be inside an iCloud-evictable folder. Install should refuse a `library_dir` under `~/Music/library` and warn for Desktop/Documents when "Optimize Mac Storage" is on.
4. **One terminal state per capture (my I1)** should become a shared assurance test across whichever design wins. Kill each process at each step, then assert exactly one of {inserted, inboxed, dead-letter with WAV, failed + alert}.

## 5. What I will change in my draft (round 3 preview)

- **Adopt:** long-poll; LS-fit BPM; timeline/segment (whole buffer uploaded); windowed S-KEY + RSS budget; vendored S-KEY; spacing-mode downbeat check; per-clip regression gate; green audits; Origin check; 180 s / Alt+Shift+S defaults.
- **Fix for the new decisions:** remove my "relative-only can be green with margin ≥ 0.08" (relative is now never green); keep the gate at ≤ 5 % with ≥ 30 greens.
- **Keep, and push for in synthesis:**
  - server-side cursor + lease + stale → Inbox;
  - `file_path` dedupe;
  - subprocess analysis with attempts-before-run;
  - a durable extension outbox owned by the SW;
  - release dirs + symlink with auto-rollback on a failed readiness check;
  - write-once library + rebuildable DB;
  - `doctor`.
