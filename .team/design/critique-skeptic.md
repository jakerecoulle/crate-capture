# Critique (skeptic / red team), round 2

Reviewed: `draft-pragmatist.md`, `draft-robustness.md`, `spike-deps.md`. Checked against the charter decision log (2026-12-20). Evidence is either **[V]**, run in my scratch venv, or quoted from the drafts.

## Corrections to my own draft (taken from spike-deps)
- **S-KEY weights are non-commercial research only.** Only the code is MIT ([V], README line 128). My draft's E10 said MIT. I'll fix it in round 3. This doesn't matter for personal use, but it blocks any v2 cloud or commercial use.
- **The torch 2.7 lock isn't forced.** spike-deps shows `override-dependencies` resolves torch 2.16 / numpy 2.5 with S-KEY. Python 3.12 + `essentia==2.1b6.dev1389` is still the real pin. I'll soften E9.

## Cross-cutting bug in both drafts: BPM from the median inter-beat interval

Both drafts compute `t_bt = 60 / median(diff(beats))` (pragmatist §2.5; robustness §3.1 `beat_this_bpm`, and `essentia_bpm_ticks` the same way). Beat This! beats land on a 50 fps grid, so the median IBI is a whole number of frames. On perfectly steady, frame-quantized beats [V]:

| True BPM | median-IBI BPM | error | LS fit |
|---|---|---|---|
| 85 | 85.71 | +0.84% | 85.000 |
| 140 | **142.86** | **+2.04%** | 140.000 |
| 171.43 | **176.47** | **+2.94%** | 171.429 |
| 174 | 176.47 | +1.42% | 173.998 |

The charter defines "wrong" as > 2% off. At 140 or 171 BPM both drafts output a wrong BPM on a flawless track. Two outcomes follow, both bad:
- **Silent error:** Essentia's median-of-ticks is quantized too (hop ≈ 11.6 ms, so 171.4 → 172.27, the exact value spike-deps observed). Both estimators can land within 2% of each other and > 2% off the label, which gives wrong-but-green.
- **False alarm:** the quantization errors differ and the pair falls outside the 2% "same" window, which gives red.

**Fix (mandatory):** BPM = 60 / slope of a least-squares fit of beat index vs time, for both estimators. Compute drift from LS residuals or windowed LS fits. spike-deps' own snippet already does this. Neither draft adopted it in its signal table.

## Cross-cutting bug in both drafts: S-KEY over the whole segment uses ~5 GB
Both drafts run S-KEY once over the whole analyzed span (robustness §3.1 `mean(chromanet(...))`; pragmatist `skey_x`). On 180 s that peaks at **4.95 GB RSS** [V] while Live is running. Windowed inference (20 s window, 10 s hop) cuts the process peak to 1.8 GB. The per-window vote share is also a free confidence signal. Window length changes answers on short material (nocturne: full file correct, 20 s windows wrong), so the window has to be a calibrated parameter, not a constant.

---

## Pragmatist

**Steal**
- **Cached signals (`signals.jsonl`) + labels for the CI gate.** It's better than my self-hosted-runner proposal: fast, deterministic, no copyrighted audio in git or on runners. I'm adopting it, with robustness's `analyzer_version` check (see below).
- The flat **op-list** device executor with **readback before ack**. It's simpler than my insert-plan/apply split and gives the self-test for free.
- The **origin check** (403 if an `Origin` header is present and it isn't an extension). It's cheap and blocks drive-by POSTs.
- Its rule table already follows the logged decisions: B3/K2 make octave or relative agreement yellow regardless of metadata. It's the cleanest of the three on R1.

**Attack: the long-poll event log.** The transport is fine. Node 22 `fetch` with a 25 s poll is as good as WS, and simpler in Max. The bug is that **the cursor is owned by the client**:
1. **Cursor loss replays all history.** `device-cursor.json` is deleted, reset by a reinstall, or unreadable. The device then polls `after=0` and inserts every capture ever made into whatever set is open. Nothing on the server stops it, because `acked_at` is stored but never used to filter.
2. **Two device instances share one cursor file.** The device is in the default template, and the user also drops it on a track, or duplicates a track containing it. Both poll the same cursor and both insert, so you get duplicate tracks. The draft accepts "one duplicate on crash", but this is a systematic duplicate. There's no lease and no `file_path` dedupe.
3. **Crash between insert and cursor write** duplicates a track. That's accepted, but it's cheap to fix with a `file_path` scan before inserting (robustness I3).
   - **Fix:** the server advances the cursor on ack (`after` becomes a hint, `max(after, server_cursor)`), a single `inserter` lease (latest `hello` wins), and a `file_path` scan before inserting. With those three, long-poll is acceptable and I'd take it over WS.

**Other failure scenarios**
- **Segmentation only on YouTube-id change.** Diggers scrub within a video. A seek breaks beat phase, so the LS fit across it gets wrong or drifting → `cv` red (a false alarm). Pauses in mid-buffer make it worse. Keep the id-change boundary, but also send seek/pause events. The A1 timeline from my draft requires a content script in the YouTube embed frame (unverified). The fallback is to analyze only the most recent contiguous segment that contains [in, out].
- **Fusion "value = t_meta when bpm_agree (incl. ×2)".** The level is yellow (B4), so the charter holds. But the *warp* is then computed at the metadata's octave (`bar = 240/bpm`), which disagrees with the measured beats whenever metadata is the wrong octave. Warp from measured beats. Put the metadata octave in the candidates only.
- **ES5 classic `js`.** `v8` ships in Max 9.1.5 [V]. Its LiveAPI support is unverified, and F2 should settle that, not the draft.
- **The amxd is committed frozen per release, and freezing is a manual GUI step.** Fine, but day-to-day development should use an unfrozen device loading `device/src` so diffs are reviewable.

---

## Robustness

**Steal**
- **The `analyzer_version` stamp in every result and snapshot**, with the gate failing on a mismatch. That closes the hole in the cached-signals gate: estimator code changes can't silently bypass the gate.
- **The green-fraction floor** (I had one too) and the **corrections loop** into golden candidates.
- **The `file_path` idempotency scan** (I3), the **readback-verified warp**, and **"failure ⇒ clip still lands red"** (I1/I2). These are the right invariants.
- **Mirroring the Beat This! checkpoint as a release asset** (JKU is a single point of failure), sha-pinned, with no network at analysis time.
- **The custom header + CORS preflight** trick, and **nice / `torch.set_num_threads(2)`** to protect Live's audio thread.

**Attack: R1 violations (blocking).** The rule table lets estimator disagreement through as green, contradicting the 2026-12-20 decision ("half/double BPM or relative key agreement is never green; metadata can't alone raise to green"):
1. **BPM:** `EST_OCTAVE_ONLY` fires only "and no meta", and `EST_DISAGREE_META_RESOLVED` covers only triplet/different. **Beat This 85, Essentia 170, Samplette 85** fires no BPM rule (META_DISAGREE doesn't fire either, because meta agrees with A), so the result is **green**. That's metadata breaking an octave tie on its own. It's exactly the Beat This! half-tempo case spike-deps found (87 vs 174).
2. **Key:** `EST_RELATIVE_ONLY` fires only when `skey_margin < 0.08`. **S-KEY "F major" at margin 0.12, Essentia edma "D minor"** fires no rule, so the result is **green**, although the two estimators only agree up to relative.
3. **Label/grid inconsistency:** fusion note "octave: label uses M; grid uses beats". The clip name says 170 BPM while the warp is built from 85-BPM beats. The user reads one tempo and hears another.
4. **The gate threshold contradicts the logged decision:** `≤ 0.02, or ≤ 1 clip while green < 50` against the charter's `≤ 5% with ≥ 30 green`. Align with the charter.
   - **Fix:** `EST_OCTAVE_ONLY` and `EST_RELATIVE_ONLY` fire unconditionally at yellow (meta or margin may only add reasons). Name and grid both come from measured beats; the metadata value goes into candidates only.

**Attack: ring buffer analyzed whole, no segmentation.** `analyzed_span: "buffer"`, and `capture-meta.v1` has no segment or track-change field. With 120 s of buffer and Samplette's next/previous, analysis will routinely mix two or three records: a confident blend, which is the most dangerous kind of silent error. Pragmatist has at least the YouTube-id boundary. Robustness has nothing.

**Attack: complexity.** That's 21 features for a single-user loopback tool. Every mechanism adds its own failure modes, tests and integration surface, and spends dev-team time that R1 calibration needs more. Specific costs:
- **Lease with ping-miss handover (30 s).** If Live's main thread is blocked loading a large set, Node keeps ponging, so that's fine. But a hung actuator (one command in flight with a 15 s timeout, repeating) keeps the lease while inserting nothing. "Latest hello wins" is simpler and recovers faster.
- **Stale → Inbox after 15 min.** This changes R4 behavior. A common workflow is "dig in the browser for an hour, then open Live", and every capture lands in an Inbox needing per-item clicks. It's a taste call, so it has to go to the user (charter: UX taste). Default it **off** until the user decides.
- **Downbeat-aligned `clip.wav`** ("starts at the first downbeat at or after the in-point"):
  - It discards up to one bar of the user's chosen region (2.8 s at 85 BPM).
  - When `DOWNBEAT_UNRELIABLE` fires (spike-deps: common on static harmony), it cuts at a wrong beat, destroying audio the user selected on the strength of a signal the system itself distrusts.
  - Keep the exact region. Put beat 0 at the downbeat via the marker (S1 checks negative-beat behavior). Trim only as the fallback when markers fail.
- **SHA-256 of each 35 MB WAV in WebCrypto, 409 `ID_CONFLICT`, `X-Request-Id` on every response, `reindex`, `replay`, upgrade auto-rollback with DB restore, ≥ 10 doctor checks.** Each is reasonable on its own. Together they are weeks of work. **Cut to v1:**
  - `/health` + `/ready`
  - the outbox + server cursor + lease (latest wins) + `file_path` dedupe
  - the extension retry queue with dead-letter download
  - a manual `rollback.sh`
  - a 5-check `doctor`
  - Defer the rest to `followups.md`.
- **The chaos harness (F21) gates release with real estimators on Linux.** Keep three scenarios: kill the service mid-analysis, kill the device before ack, and service down at upload. That covers I1–I3 at a third of the cost.
- **Subprocess worker pool.** One worker subprocess is worth it, because it isolates crashes and releases model memory. A pool isn't: there's one user, captures are serial, and with three model sets loaded in parallel, RAM goes up.

**Smaller**
- The TEMPO_DRIFT robust cv (MAD) is immune to frame alternation [V: 0.0 on steady beats], so that part is fine. It's the median-IBI BPM next to it that's wrong (table above).
- `downbeat_ratio > 0.5 or < 0.1` is good. Add a check that downbeat *spacing* is consistent at 3 or 4, since ratio alone passes a 1-in-4 pattern with the wrong phase.

---

## What neither draft has (and the merged design needs)
1. LS-fit BPM (above). It's the cheapest real accuracy win available.
2. Windowed S-KEY: memory, plus vote-share confidence.
3. Server-owned cursor + inserter lease + `file_path` dedupe. The pragmatist transport plus the robustness invariants.
4. Segmentation by YouTube id plus seek/pause events (contiguous span containing [in, out]).
5. Honest statistics in the report: a Clopper–Pearson upper bound beside the point estimate (the pragmatist report has an exact-binomial bound; keep it), plus the **per-clip regression diff** vs the last accepted snapshot. That is the only gate that is meaningful while n < 30 green.
6. Random green audits in use (my F15). The review loop only labels yellow/red clips, so it never measures silent errors. Green audits are the only in-the-wild measure of wrong-but-green.

## Recommended merge
Start from the pragmatist skeleton: feature count, long-poll, op executor, cached-signals gate. Add robustness's invariants I1–I4, `analyzer_version`, model mirroring and nice/threads. Add from mine: LS fit, windowed S-KEY, segmentation, server cursor + lease, Clopper–Pearson + regression diff, green audits, and the red-by-default rollout. Fix the robustness rule table before any developer copies it.
