# F15 test plan: install / upgrade / rollback / uninstall / doctor / launchd

Written from the spec before any F15 code. Author: assurance. Date 2026-12-21.
Sources: charter (R7 $0 local, R9 no data loss, R1; decision log), implementation.md (§2 runtime paths, §6 F15, §7 Deploy / plist / Rollback, W3/W4 user steps, `/ready` checks in §3.1), wave2-rulings (F6 A10 stub pipeline flag, lease sticky), followups (F1 m5 plist-lint when `scripts/launchd/` exists; F20 setup doc; CI Node file list), existing `scripts/ci/plist_lint.py` and `scripts/ci/fixtures/plist/`, `service/src/crate_capture/{cli,config}.py`, `Makefile` stubs, `device/SELFTEST.md`.

F15 touches the user's machine more than any other feature: launchd, a service venv, the device file and the extension copy. Its R1 risks are indirect but real: an install that runs the **stub** pipeline (every capture red, or worse, mislabelled), an upgrade that **resets** thresholds or `calibrating`, a rollback that restores old code on a migrated DB and loses captures, a doctor that says "OK" while the service is broken. R9 risks are data loss on upgrade or uninstall.

## Safety rules for this plan (hard)
- **Every test runs with `HOME` set to a fresh temp dir** (`export HOME=$(mktemp -d)`), plus `CRATE_CAPTURE_HOME`, library and log dir inside it. A first line in every harness aborts if `$HOME` equals the real home or does not start with the temp root.
- Tests never read, write, list or delete the user's real Ableton Music folder, or the Ableton Preferences folder in their Library, or any Live project. The device copy step writes to a User Library path **inside the temp HOME** (the script takes `--device-dir`/env override; Q A2). A canary tree (`$HOME/Music/Ableton/User Library/...` with a sentinel file and a fake "project") is hashed before and after every test; any change outside the declared device path fails.
- No test touches the user's live launchd service. Tests use a **test label** (`com.cratecapture.test.<rand>`) and a **test port**, never `com.cratecapture.service` or 47823. A harness guard refuses to run if the real label is loaded and the label override is unset (Q A1).
- Real-`launchctl` tests are **local-only** (macOS) or run on the weekly macOS CI with the same temp HOME and test label. Everything else runs on ubuntu with a `launchctl` shim on `PATH` that records calls and simulates states.
- No sudo anywhere; a test asserts no script calls `sudo` or writes outside `$HOME`.

Type key. **unit** = pytest (doctor logic, plist rendering, path checks). **integration** = bats-style shell tests in a temp HOME with a fake service and a launchctl shim. **e2e** = real service from a release bundle fixture, real or shimmed launchctl. **CI** = ubuntu job (shell tests with the shim, plist lint, shellcheck). **local-only** = real macOS launchd (and weekly macOS CI).

Fixtures: `bundle-v1`, `bundle-v2` (tiny fake releases: a `crate-capture` entrypoint script, `uv.lock`, vendor dir, model manifest with sha) so install tests need no network and no torch; `bundle-bad-sha`; `bundle-v2-broken` (service exits at boot or `/ready` never ok); `bundle-v2-migrates` (adds a column, additive); a real-service bundle for e2e.

## R1 / R9. Paths where a wrong answer could be silent or data could be lost (run first)

| T-id | Case | Steps / expected | Type |
|---|---|---|---|
| T01 | Install never leaves the stub pipeline running | After install, `GET /health` has `pipeline != "stub"` (F6 A10) once F12 exists; until then install prints a warning and `doctor` exits non-zero ("analysis pipeline is a stub: every capture is red"). A release install with a stub pipeline must not report success silently. | integration, CI |
| T02 | Upgrade keeps thresholds and `calibrating` | `/health.calibrating` and the thresholds file hash before upgrade equal those shipped in the new bundle, never a hidden local override; upgrade log prints old and new `thresholds` version. Rollback restores the previous pair together (code and thresholds from the same release dir). | integration, CI |
| T03 | No capture lost across upgrade | Seed a DB with captures in each state (`received`, `analyzing`, `delivering`, `inboxed`, `inserted`, `insert_failed`) plus a pending event. Upgrade -> counts per state identical or advanced legitimately (an `analyzing` one may be re-run, attempts unchanged or +1), the library WAVs unchanged by sha, event log intact, no capture duplicated. | e2e, CI |
| T04 | Backup before migration, verified | Upgrade makes `sqlite3 .backup` of the DB first; `PRAGMA integrity_check` on the backup is `ok`; backup path printed. Backup fails (disk full, read-only) -> upgrade aborts before touching `current`. | integration, CI |
| T05 | Rollback after a migration | `bundle-v2-migrates` upgrade, new captures arrive, rollback to v1: v1 starts on the migrated DB (additive only), all captures including new ones present, none lost. A non-additive migration in a test bundle -> rollback script restores the pre-upgrade backup only when the user passes `--restore-db`, otherwise refuses with a clear message (Q A6). | integration, CI |
| T06 | Upgrade auto-reverts when `/ready` fails | `bundle-v2-broken`: after 60 s without `/ready`, `current` points back to v1, service restarted and `/ready` ok, exit code non-zero, message names why, the broken release dir is kept for inspection. The revert itself failing (v1 also down) -> loud error, doctor red. Time budget: revert complete by 75 s with default timings (timings overridable for tests). | integration, CI + local-only |
| T07 | Uninstall keeps the library and the DB | After uninstall: library WAVs and DB (`state.sqlite`) still present and byte-identical; only the launchd agent, plist, `current`, `releases`, extension and device copies that F15 created are removed. Output lists what was kept and where (Q A4). | integration, CI |
| T08 | Library path refuses iCloud | Library path (config or `--library`) under `~/Music/library`, `com~apple~CloudDocs`, "iCloud Drive", or a symlink / `..` / bind that resolves there: install refuses before writing anything; same for `upgrade` when config changed. A sync folder in iCloud is allowed (that is F16's purpose) and install says nothing. `/ready.library` also fails for such a path. | unit + integration, CI |
| T09 | Doctor cannot say "OK" while broken | One test per failing check (agent not loaded, `/ready` 503 each failing sub-check, model sha mismatch, disk below threshold, oldest non-final age > limit, unacked events > 0 with inserter silent, stub pipeline, `last_errors` with `ALERT_FAILED`, wrong-green audit count > 0). Each yields a non-zero exit and names the check. A check that **errors** (cannot run) is a failure, never a pass. | unit + integration, CI |
| T10 | Doctor is read-only and truthful about calibration | Doctor makes no writes (tree hash identical, no DB writes: DB opened read-only or via `/status`), prints `calibrating: true` and the `audit {n, wrong_green}` line so a user never believes green is verified. | unit, CI |
| T11 | Install never uses the working tree | Running `install.sh` from a dirty git checkout installs only from a tag or bundle path: `releases/<tag>` contents equal the bundle, the repo's uncommitted files are not present. | integration, CI |
| T12 | A crash loop is visible | Service that exits 1 at boot under KeepAlive: doctor reports the agent state "spawn scheduled / last exit code 1 / runs > N", not "loaded". Shim supplies `launchctl print` text from real macOS samples. | unit, CI + local-only |

## Install

| T-id | Case | Expected | Type |
|---|---|---|---|
| T20 | Fresh HOME install | `install.sh v0.3.0` (bundle path) in an empty temp HOME: dirs created, `current` -> `releases/v0.3.0`, plist rendered with absolute paths, agent bootstrapped, `/ready` ok within 30 s, extension copied to `extension/current`, device file copied to the (temp) User Library, exit 0, summary printed. | e2e, CI (shim) + local-only (real launchd) |
| T21 | Idempotent | Run install twice: no error, no second agent, same `current`, `/ready` ok, device file `.prev` not clobbered by an identical copy. | integration, CI |
| T22 | Partial state recovery | Pre-seed: half-written `releases/<tag>.tmp`, dangling `current`, agent loaded with old plist, plist present but agent not loaded, `releases/<tag>` present but incomplete (no venv): install repairs or refuses with a message; never flips `current` to an incomplete release. | integration, CI |
| T23 | Bad model sha | `bundle-bad-sha`: install aborts before flipping `current`; nothing running changes; exit non-zero; message names the model. | integration, CI |
| T24 | Network blocked after fetch | Models fetched at install; afterwards service boots with network disabled (shim `CRATE_OFFLINE=1`), `/ready.models` ok. | integration, CI |
| T25 | Port in use | Another process holds the service port: install detects, reports which process (`lsof`), does not kill it, exit non-zero, nothing half-installed. | integration, CI + local-only |
| T26 | HOME with spaces, unicode, apostrophe | `HOME="/tmp/x y/Zoé's home"`: plist `ProgramArguments`, log paths, env all correct (plistlib round trip), service starts, scripts quote every expansion (shellcheck clean). | integration, CI |
| T27 | Missing prerequisites | No `uv`, no `sqlite3`, old macOS, missing `curl`/`gh` for fetch, wrong arch: each gives a one-line fix and exit non-zero before any write. | integration, CI |
| T28 | Disk full / read-only | Out of space mid-copy of the venv or the extension: abort, remove partial dir, previous release untouched, exit non-zero. | integration (tmpfs / quota), local-only |
| T29 | Concurrent runs | Two `install`/`upgrade` at once: second exits with "another operation in progress" (lock file with pid, stale lock detected and cleared when the pid is dead). | integration, CI |
| T30 | No sudo, no writes outside `$HOME` | Scan: `grep sudo` zero; run under a write-deny wrapper (macOS `sandbox-exec` deny file-write outside the temp HOME) -> succeeds. | integration, local-only |
| T31 | Env in plist | `CRATE_CAPTURE_HOME`, `TORCH_HOME=<state>/models`, `PATH` includes `/opt/homebrew/bin`; `KeepAlive={SuccessfulExit:false}`, `RunAtLoad`, `ThrottleInterval=10`, `Nice=5`; log dir exists before bootstrap (launchd does not create it). | unit, CI |
| T32 | Docs match scripts | Every command in `docs/setup.md` and `docs/operations.md` is extracted and run with `--help`/dry-run: flags exist. Dependency list in setup doc names no paid service (R7). | unit, CI |
| T33 | Extension copy | `extension/current` contains the built extension with the pinned `key` (extension id `kgbhjcpfldnmldjocipmbjbfhdpebhef`); previous kept as `prev`; a second install keeps one `prev`; copy is atomic (tmp + rename) so Chrome's loaded path is never half-written. | integration, CI |
| T34 | Device copy | `.amxd` copied to the User Library device dir (temp) atomically; existing file becomes `.prev`; a user-modified existing file is preserved in `.prev` not overwritten silently; dest dir absent -> created; install never writes elsewhere in the Ableton tree and never reads Ableton Preferences (Q A2). | integration, CI |

## Upgrade / rollback

| T-id | Case | Expected | Type |
|---|---|---|---|
| T40 | Happy path | v1 -> v2: backup, `uv sync --frozen`, models, flip, kickstart, `/ready`, extension and device copied with `prev`; `/health.version` is v2. | e2e, CI (shim) + local-only |
| T41 | Upgrade to the same version | No-op or reinstall with a note; DB untouched. | integration, CI |
| T42 | Upgrade while captures are flowing | Fake extension uploads every 1 s and a fake device polls during the upgrade: uploads during the gap get retried (service down) and land once each; device recovers via backoff; I1 holds after (every capture in exactly one final state or extension `dead`). | e2e, CI |
| T43 | Upgrade while `analyzing` | A job mid-analysis when kickstart -k kills the child: attempt counter, exactly one insert event after restart (T17 behaviour). | e2e (real worker once F12 exists) |
| T44 | Service never left down | Whatever fails (venv sync, model fetch, flip, bootstrap), the final state is "previous release running" or a loud failure with doctor red. Fault injection at each step. | integration, CI |
| T45 | Rollback happy path | `rollback.sh`: `current` -> previous, kickstart, `/ready`, extension `prev` -> `current`, device `.prev` restored; `/health.version` is v1; DB intact. Then upgrade again works. | integration, CI + local-only |
| T46 | Rollback without a previous release | Exit non-zero, "nothing to roll back to", nothing changed. | integration, CI |
| T47 | Rollback target missing/corrupt | `prev` dir removed or incomplete: refuse, say which, no flip. | integration, CI |
| T48 | Release pruning | Keep the last 3 releases and always the one `current` and the rollback target; pruning never removes the running release. | integration, CI |
| T49 | Extension reload reminder | Upgrade and rollback print "Reload the extension at chrome://extensions" (no automatic Chrome control). | integration, CI |

## launchd behaviour (real macOS, test label, temp HOME)

| T-id | Case | Expected | Type |
|---|---|---|---|
| T60 | `kill -9` | Kill the service pid: back and `/ready` ok within 10 s (ThrottleInterval); capture in flight is retried by the extension; counts consistent. | local-only |
| T61 | Clean exit does not respawn | `SuccessfulExit:false`: a clean `serve` exit (SIGTERM handled) stays down; `launchctl kickstart` brings it back. Document. | local-only |
| T62 | Login / reboot | `RunAtLoad`: after logout/login (or `bootout` + `bootstrap`) the service runs. Manual, once per release. | local-only |
| T63 | Bootstrap already loaded | Install over a loaded agent: `bootout` first or `kickstart -k`; no "already bootstrapped" failure. | local-only + integration, CI (shim) |
| T64 | Domain is `gui/$UID` | Tests assert the exact `launchctl` argument lists used (shim log) for bootstrap, bootout, kickstart, print; no `load`/`unload` legacy unless asked (Q A8). | integration, CI |
| T65 | Logs | stdout/stderr land in `~/Library/Logs/crate-capture/` (temp HOME); rotate or size-capped (Q A10); a ten-minute run does not grow unbounded. | local-only |
| T66 | Nice and RSS | `Nice=5` visible in `ps`; service idle RSS recorded. | local-only |
| T67 | Plist lint | `scripts/ci/plist_lint.py` passes the real template and its `--self-test` still rejects bad fixtures; **new:** lint fails when `scripts/launchd/` exists but the template does not (F1 m5); `plutil -lint` on a rendered copy (macOS). Template path `scripts/launchd/com.cratecapture.service.plist.tmpl`. | unit, CI + local-only |
| T68 | Cleanup | Test teardown always boots out the **test** label and deletes the temp HOME; assertion at end that the real label's state is unchanged (print before/after, read-only). | local-only |

## Uninstall

| T-id | Case | Expected | Type |
|---|---|---|---|
| T70 | Full uninstall | Agent booted out, plist removed, `current` and `releases` removed, extension `current/prev` and device copies removed **only if they match what F15 installed** (hash); a user-modified `.amxd` is left and reported. | integration, CI |
| T71 | `rm -rf` safety | Variables empty or unset (`HOME` unset, `CRATE_CAPTURE_HOME=""`, path `/`, `$HOME`, a symlink to elsewhere): script refuses with an error and deletes nothing (`set -u`, explicit guards). Property test with a list of dangerous values. | integration, CI |
| T72 | Re-install after uninstall | Library and DB reused: previous captures still listed via `/captures`; no migration error. | e2e, CI |
| T73 | Uninstall when not installed / agent not loaded | Exit 0 with "nothing to do", no errors from `launchctl bootout` noise. | integration, CI |
| T74 | `--purge` | If it exists (Q A4): requires typing the library path to confirm; lists sizes; still refuses outside `$HOME`. | integration, CI |

## Doctor

| T-id | Case | Expected | Type |
|---|---|---|---|
| T80 | Healthy | All checks ok -> exit 0; a table of checks with value and threshold; `--json` output validates against a documented schema. | unit + integration, CI |
| T81 | Checks present | launchd loaded (via `launchctl print`), `/ready` and each sub-check, model sha (recomputed), disk free, oldest non-final age, unacked events, sync backlog, last errors, version, calibrating, pipeline kind. | unit, CI |
| T82 | Service down | Cannot reach `127.0.0.1`: doctor still runs the offline checks (agent, files, models, disk, DB readable read-only) and reports service unreachable, exit non-zero. | integration, CI |
| T83 | Corrupt DB / missing library / read-only library | Each flagged with the path; no traceback. | unit, CI |
| T84 | Model file replaced (sha mismatch) | Flagged red; names the file and expected vs actual sha. | unit, CI |
| T85 | Output hygiene | No secrets, no full home path leaks beyond what the user needs; exit codes documented (0 ok, 1 problems, 2 doctor itself failed). | unit, CI |
| T86 | Exit code per severity | Warnings (e.g. calibrating) exit 0 with a warning line; errors exit 1 (Q A5). | unit, CI |

## Cross-feature

| T-id | Case | Type |
|---|---|---|
| T90 | F6: after install, `/ready` shape equals contract; `/status` fresh-install example validates; upgrade retains `events` cursors and the sticky lease row (device mid-poll is not double-inserted). | e2e, CI |
| T91 | F8/F14: device keeps polling across an upgrade (backoff 1/2/5/10 s); the insert pause after a service restart is bounded by the lease TTL; nothing double-inserted (needs F6 lease-release fix, see F14 A1). | e2e, CI |
| T92 | F9/F3: extension outbox rides out the upgrade gap; no `dead` records caused by a 5xx/connection refusal. | e2e, CI |
| T93 | F13: alerts still work under launchd (osascript from a LaunchAgent session). | local-only |
| T94 | F16: sync dir in config survives upgrade; relative vs absolute paths; iCloud sync dir allowed. | integration, CI |
| T95 | F18: `build_release.sh` bundle layout equals what `install.sh` expects (bundle fixture generated by the real script on CI). | integration, CI |
| T96 | F20: the W3/W4 user steps in implementation.md §7 are executable as written (`scripts/install.sh v0.3.0`, `upgrade.sh v1.0.0`, `rollback.sh`). | local-only |
| T97 | F1: shellcheck on `scripts/*.sh`, plist lint, `bash -n`; CI job path filters include `scripts/**`. | CI |

## Open questions for the leader

1. **A1. Test label and port.** To keep tests off the user's real service, scripts need an env override for the launchd label and the port (`CRATE_LABEL`, `CRATE_CAPTURE_PORT`). Suggested: yes, defaults stay `com.cratecapture.service` and 47823; harness refuses to run with defaults on the user's real HOME.
2. **A2. Where does the device file go, and how is it found?** The User Library lives under the Ableton Music folder, and Live's Library setting lives in the Ableton Preferences folder. Suggested: default `$HOME/Music/Ableton/User Library/Presets/Audio Effects/Max Audio Effect/`, a `--device-dir` override, never read Ableton Preferences; if the default does not exist, print the manual copy step instead of guessing. Tests only ever use a temp HOME.
3. **A3. Release source.** Does `install.sh <tag>` download from the private GitHub release (needs `gh auth`) or take a local bundle path? Suggested: both; tests use a local bundle; document `gh release download` for the tag form.
4. **A4. Uninstall scope.** Suggested: keep library, DB, config and logs; remove agent, plist, releases, `current`, extension copy and the device file only if unmodified; `--purge` optional with typed confirmation.
5. **A5. Doctor exit codes and the stub.** Suggested: 0 ok, 1 error, 2 doctor failure; stub pipeline = error (not warning) in a release install; calibrating = warning.
6. **A6. Rollback with a migrated DB.** Suggested: migrations stay additive (old code tolerates new columns); a non-additive migration needs an explicit `--restore-db` using the pre-upgrade backup, never silent.
7. **A7. Upgrade with work in flight.** Suggested: no drain; rely on retry, attempts and the lease design (T42, T43); upgrade prints the in-flight counts and proceeds.
8. **A8. launchctl commands.** Suggested: `bootstrap`/`bootout`/`kickstart -k`/`print` with `gui/$UID`; no legacy `load`. Minimum macOS version stated in setup.md.
9. **A9. Auto-revert window.** Suggested: 60 s as written, with a `CRATE_READY_TIMEOUT_S` env so tests run in seconds.
10. **A10. Log rotation.** Suggested: size-capped by the service logger (rotating file handler) rather than newsyslog; launchd stdout/stderr only for crashes.
11. **A11. Weekly macOS CI.** Suggested: run the real-launchd rows (T20, T40, T45, T60 minus reboot, T63, T67) there with the test label; ubuntu runs the shim versions on every PR touching `scripts/**`.
