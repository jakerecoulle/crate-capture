# Open questions: charter ambiguities and untestable wording

Each item: problem, then suggested rewording. Leader decides within scope; items marked (USER) need the user.

## Q1 (R1, blocker for design review). "Silent-error rate ... gated in CI" has no threshold or sample size
Design doc says "~0". With ~50 clips and maybe 20-30 green, zero observed errors cannot statistically demonstrate a low rate (95% upper bound on 0/25 is ~11%). 
Suggested: "CI fails if silent-error rate on the golden set exceeds X% (proposed: 0 wrong-but-green on a set of at least N greens; report the exact-binomial 95% upper bound alongside), and fails if false-alarm rate exceeds Y% (proposed 50% initially, tightened later). Golden set minimum 50 clips, key and BPM labeled separately." (USER for X/N/Y if taste call.)

## Q2 (R1/R3). "Wrong" is undefined
Needs scoring definitions. Suggested: BPM correct = within 2% of label (octave errors count as WRONG for silent-error purposes, since x2 errors matter to the warp even though fusion treats them as agreeing); key correct = exact match of tonic and mode (relative major/minor counted wrong; optionally report mir_eval weighted score separately). Clip is wrong if either BPM or key is wrong.

## Q3 (R1). "Always alert" across four channels, two not CI-testable
macOS notification and clip color in Live cannot be asserted in CI. Suggested: "Alert dispatch is asserted in CI for service-side channels (notification command invoked, event payload carries color and '?' flag, extension badge state set); clip color and Needs-review list are verified by the M4L manual checklist." Also decide what happens if notification permission is denied (suggest: logged plus device list still populated).

## Q4 (R1). Is "green" allowed for a result built from < 30 s audio or from metadata alone?
Charter says every result has confidence; design doc says <30 s lowers it. Suggested: "audio under 30 s can never be green."

## Q5 (R2). Ring buffer length and hotkey undefined
"Whole ring buffer" has no size; hotkey unspecified; "marks in/out" does not say what a single press does. Suggested: "Ring buffer holds the last N seconds (proposed 120) of tab audio; hotkey (default Alt+Shift+C, configurable) first press marks in, second marks out; if out is missing, region is the last M seconds (proposed 30)."

## Q6 (R2). Metadata "when present" and scrape robustness
Suggested: "Metadata fields title, artist, year, YouTube id are required; key/tempo optional. Missing required fields yield a visible warning on the capture rather than a silent blank." Tested against 5 saved pages.

## Q7 (R3). Accuracy targets for BPM, downbeat, key absent
Only R1 is gated. Suggested: "Report BPM accuracy (2% tolerance), downbeat F-measure (70 ms), key accuracy on the golden set; CI records them and fails on regression versus the checked-in baseline by more than 3 points." Needs a baseline run first.

## Q8 (R4). "Warps to project tempo" and "in sync" tolerance
Suggested: "After insert, clip warping is on, warp marker places the detected first downbeat at beat 0, and the clip's beat grid aligns with the click track within 20 ms across 8 bars (self-test reads warp markers; ear check as manual confirmation)." Also specify behavior on a red result (insert anyway, flagged), and when the project tempo differs by an octave.

## Q9 (R5). Scope of "dropping a file" and "Apply"
Suggested: "Selecting an audio clip with a file_path, or dropping an audio file, shows key, BPM and confidence within T seconds (proposed 30 s for a 4 min file); non-audio, MIDI, or unsaved-clip selections show an explicit 'cannot analyze' message. Apply is idempotent."

## Q10 (R6). "Cloud copy" vs sync folder, "off the critical path" unquantified
Charter says v1 = configurable local sync folder. Suggested rewording of R6: "Every capture (WAV, metadata JSON, result JSON) is copied to a configurable sync folder by a background worker; analysis-to-insert latency is unchanged (within 5%) when the folder is unavailable; copies missing after an outage are completed on the next run; checksums match." Note "cloud" is then not literally tested; confirm the user accepts that.

## Q11 (R7). "$0" is not directly testable
Suggested: "No paid service, account, or license is required to build, run, or test v1 (checked by a dependency/services audit in docs); setup from clean checkout takes one documented page and works on macOS Apple Silicon with Python via uv, Node 24, Live 12.4.16."

## Q12 (R8). "Unit tests for all parts" includes the M4L device
Device cannot run in Live in CI. Suggested: "Unit tests for extension (vitest), service (pytest) and device JS logic (mocked LiveAPI) run in CI; the Max patcher itself is covered by the manual self-test checklist." Also state required checks on PRs and whether the golden-set job runs on every PR or nightly (suggest every PR for the service).

## Q13 (R8/Deliverable 3). Golden set dependency on the user
Real labels need the user's ears and are not available at kickoff. Suggested: "Until user labels land, the CI gate runs on synthetic fixtures with known ground truth and the report states 'provisional'; R1 and R3 stay below 'verified' until the real golden set passes." Leader should ask the user for a labeling date.

## Q14 (R9). "No data loss on failure" unbounded
Suggested: "A capture acknowledged by the service (HTTP 2xx) survives service kill and restart (fsync'd before ack); device queue holds up to N events (proposed 100) in order, persisted across Live restarts or explicitly documented as not; exceeding N raises a loud alert rather than dropping silently."

## Q15 (charter). Priority order vs milestone order
R4 (priority 2) has no value without R3 output; M1 (device) comes first with hard-coded path. Not a defect, but confirm that priority governs scheduling of review effort, not build order.

---
## Status after design review (2026-12-20)

| Q | Status | Answer / where |
|---|---|---|
| Q1 | ANSWERED | SER <= 5% with >= 30 gold greens (G3); synthetic = 0 wrong-green (G5); CP bound reported. Note m2: point estimate, not bound |
| Q2 | ANSWERED | Charter log + spec 4.6 (octave and relative = wrong) |
| Q3 | ANSWERED | F13 mock-runner tests, F9 badge test, SELFTEST for color/list; denied permission -> `ALERT_FAILED` + list still populated. Badge data path still missing (B1) |
| Q4 | ANSWERED | <30 s never green (B-G1, T10) |
| Q5 | ANSWERED | 180 s, Alt+Shift+S toggle, out without in = last 30 s (F3) |
| Q6 | ANSWERED | `warnings`, 5 saved pages (F10) |
| Q7 | STILL OPEN (minor) | Only "newly wrong-green" regression (G2) and green-fraction (G4); no BPM/key accuracy regression gate; downbeat F-measure unmeasurable (M3). Leader to decide |
| Q8 | ANSWERED | readback markers <= 2 ms, 8 bars by ear; red still inserts. Octave project tempo moot (markers) |
| Q9 | ANSWERED, gaps | 60 s, "cannot analyze", Apply idempotent (F14). Unsaved clips and `/analyze` timeline case undefined (m4) |
| Q10 | ANSWERED | Sync folder accepted; latency within 5% (F16). Copied files unspecified (m9) |
| Q11 | ANSWERED, risk | Dependency audit in docs/setup.md; macOS CI minutes may cost money (M1) |
| Q12 | PARTLY OPEN | Mocked-LiveAPI tests in CI settled; whether golden.yml runs per PR or nightly not stated |
| Q13 | ANSWERED (user: ~100 OK) | Provisional gate on synthetic settled; user labeling date still needed, ~100 clips implied (M5) |
| Q14 | ANSWERED, gap | fsync before 2xx; queue is server-side, no N cap. Extension outbox cap/alert unspecified (m9) |
| Q15 | ANSWERED | Priority governs review effort, wave order governs build |
Spec section 8 questions: 1 and 2 already answered by the user (stale text); 3 decided by the leader (name shows warp tempo).
