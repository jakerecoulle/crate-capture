# Crate Capture as a Live control surface (#181 spike)

**Verdict: GO for v3**, with one gate: the manual test below has to pass in a real Live 12. Everything up to Live's
own Python objects is built and tested. The last step, the real `Live` module, can only be checked inside Live.

## What it is
- `surface/CrateCapture/` is a Live **control surface** (a "MIDI Remote Script" with no MIDI). Live loads it in
  **every set**, so nobody has to drag a device into each set.
- It starts the same Node engine the device runs (server, trim, phone relay) as a child process. It uses Live's
  bundled Node, found at run time.
- Python replaces only `lom.js`. Node sends the same insert requests over a localhost socket, not the Max outlet.

```
Chrome / phone --HTTP 127.0.0.1:47823--> Node engine (child) --JSON lines, 127.0.0.1:<random>--> Python surface --> Live
                                          device/src/node/*         device/src/node/surface.mjs      surface/CrateCapture
```

| File | Job |
|---|---|
| `surface/CrateCapture/__init__.py` | `create_instance()`: Live calls this when you pick the surface |
| `surface.py` | `_Framework` ControlSurface with no controls. Calls `Core.tick()` from `update_display` |
| `core.py` | Runs the timers on the tick, restarts the engine with backoff, routes messages |
| `engine.py` | Finds Node, starts the child, runs the socket (token hello, line protocol, non-blocking) |
| `executor.py` | The Python port of `lom.js`: same ops, guard, error codes and results |
| `device/surface_main.mjs`, `device/src/node/surface.mjs` | The engine's new `--surface <port>` mode |
| `scripts/surface/build.mjs` (`make surface`) | Copies the engine into `surface/CrateCapture/engine/` (gitignored) |

## Evidence (GO / NO-GO per op)
Sources:
- **[B]**: Live 12.4.17's own bundle, read only. That covers the `MIDI Remote Scripts` `.pyc` strings and the `Live` binary.
- **[S]**: the v2 spike #123, run in real Live through Max's LiveAPI. Max's LiveAPI is a bridge onto these same Python objects (`_MxDCore`).
- **[D]**: the public Live Python API reference (nsuspray Live_API_Doc, 11.0.0, the newest version on that site).
- **[O]**: the AbletonOSC project, which runs as a control surface driven by a `schedule_message` tick.

| Need (what `lom.js` does) | Python API | Verdict |
|---|---|---|
| New audio track at the end | `Song.create_audio_track(-1)` returns the Track | GO [D][B] |
| Arrangement clip from a file at a beat | `Track.create_audio_clip(file_path, position)` | GO [B]: in `_MxDCore/LomTypes`, which is the LOM Max uses. [S]: places it at exactly `beats`. New in 12, so not in [D] 11.0 |
| Unwarped, not looping | `Clip.warping = False`, `Clip.looping = False` | GO [D][S] (it sticks; new clips come in warped) |
| Find our clip, read it back | `Track.arrangement_clips`, `Clip.file_path/start_time/end_time` | GO [B][S] |
| Playhead, transport, record state | `Song.current_song_time`, `is_playing`, `record_mode` | GO [D][B] |
| Tempo, time signature, Arranger visible | `Song.tempo`, `signature_*`, `Application.view.is_view_visible("Arranger")` | GO [D][B] |
| Flag a failed track | `Track.name`, `Track.color`, `color_index` | GO [D][S] |
| One undo step | `Song.begin_undo_step()` / `end_undo_step()` | GO [D][B]: callable from Python (`pushbase/undo_step_handler` uses it), though Max's `info` never listed it. **Check in Live (manual test step 5)** |
| Run on Live's main thread | `update_display` (about every 100 ms) / `schedule_message` | GO [B][O] |
| Start a child process | `subprocess` + `_posixsubprocess` | GO [B]: both are compiled into Live's Python. Node for Max already spawns Node from Live |
| Localhost socket | `socket`, `select` | GO [B][O] |
| Find Node | `<App-Resources>/Max/Max.app/Contents/Resources/C74/packages/Node for Max/source/bin/osx/node/node` | GO [B]: Node v22.18.0 (universal). App-Resources is worked out from `_Framework.__file__` at run time |
| Python version | 3.11.6 (`.pyc` magic 3495 and the binary's version string) | GO [B]. The code also runs on 3.9 for the tests |

**Threading rule (followed everywhere):** no thread is started. `update_display` runs on Live's main thread. On
each tick it reads the socket without blocking, runs any due timers, and runs at most the queued insert. So every
Live call happens on the main thread and never inside a Live notification. `lom.js` defers with `Task` for the
same reason. The unwarp re-check waits 100 ms, which is one tick.

## Tests and bench
- `make test-surface`: 38 Python tests (unittest, no pytest needed). They use a fake `Live`, with the same cases
  as `lom.test.mjs`:
  - insert, playhead/clamp, late unwarp, `WARP_STUCK`, duplicate, `CLIP_CREATE_FAILED` (flagged, never deleted), `RECORDING` (no change at all), `TRACKS_CHANGED`, `READBACK_MISMATCH`, NFD paths, group/MIDI tracks;
  - deadline/abort, `reuse_track`, the guard, validation, `EXEC_CRASHED`, the queue, one undo step;
  - the socket token, restarts and the wrapper wiring.
- `node --test device/test/node/surface.test.mjs`: the engine's `--surface` mode, with the test playing Python.
- **End to end** (`EndToEndTests`):
  - the real Node engine, the real socket and the real Python executor, on the fake Live;
  - a WAV is POSTed to `/v2/drops`, and it is placed on a new track 3, unwarped, at the playhead;
  - when the surface closes, the engine exits.

| Run (3 s WAV POST, 3 runs each) | Node | Drop to placed |
|---|---|---|
| tick 10 ms | system Node 24 | 35–40 ms |
| tick 100 ms (Live's rate) | system Node 24 | 186–191 ms |
| tick 100 ms | **Live's bundled Node 22.18** | 189–197 ms |

Command: `cd surface && CRATE_E2E_TICK_MS=100 CRATE_E2E_NODE=<bundled node> python3 -m unittest tests.test_engine.EndToEndTests`.
In Live, the device's insert itself took 16 ms (#123). The extra time here is two ticks of queueing, which is acceptable against the 20 s client timeout.

## Risks
| Risk | Impact | Mitigation |
|---|---|---|
| Live update changes the Python API or moves Node for Max | Surface does not start, or an op fails | `find_node` has a `node_path` override in `~/Library/Application Support/CrateCapture/surface.json`. Errors show in Live's status bar. The engine checks Node ≥ 22.12 |
| Python version bump (3.11 now) | Syntax/stdlib drift | Plain stdlib only (`socket`, `subprocess`, `json`, `secrets`, `unicodedata`). Tested on 3.9 |
| Undo grouping differs from Max | Two undo steps per drop | `begin/end_undo_step` wraps each tick's ops. The unwarp re-ask (rare) can be its own step. Manual test step 5 |
| The device and the surface both running | The second one gets `PORT_IN_USE` | The surface shows "port in use. Remove the Crate Capture device", then retries with backoff (this also covers our own previous engine still closing when a set reloads the surface). Use one or the other |
| Another local process connects to the socket first | It could ask for inserts | Random port, a one-time token in the env (not argv), checked with `compare_digest`. A wrong token, or 5 s of silence, drops the connection |
| Engine crashes | No drops | Restarts after 1, 5, 15 and 60 s, then gives up with a message. The engine exits when the socket closes, so no orphans |
| No device panel | Nowhere to see status, press **Drop in** for held phone drops, or **Pair a phone** | Status shows in Live's status bar. Pairing: open `http://127.0.0.1:47823/pair`. **Follow-up:** add Drop in to a local page. The protocol already has `{t:"drop_in"}` and `{t:"pair"}` |
| macOS only | The Node path is the `osx` one | Windows is not in scope for v3 |
| Live's tick stops (a modal dialog) | Inserts wait | Node's deadline and `LIVE_BUSY` cover it, exactly as with the device |

## Logs
- Python side: Live's `Log.txt`, lines start with `CrateCapture:`. It is in Live's preferences folder. Read it, don't edit it.
- Engine: `~/Library/Application Support/CrateCapture/surface.log` (rotates at 1 MB).
- Status bar: "Crate Capture ready on 127.0.0.1:47823", or the reason it is not.

## Install (one time)
1. In this repo: `make surface`. This fills `surface/CrateCapture/engine/`.
2. Copy the whole `surface/CrateCapture` folder into your User Library's `Remote Scripts` folder. Make that folder
   if it is missing; it is usually `~/Music/Ableton/User Library/Remote Scripts/`. You do this step yourself; agents never write there.
3. Restart Live. Then open **Settings ▸ Link, Tempo & MIDI** and pick **CrateCapture** in an empty Control Surface row.
   Leave Input and Output as **None**.

## Uninstall
1. **Settings ▸ Link, Tempo & MIDI**: set that Control Surface row back to **None**. The engine stops at once.
2. Delete `CrateCapture` from `User Library/Remote Scripts`. Optionally delete `surface.json` and `surface.log` from
   `~/Library/Application Support/CrateCapture/`.

## Manual test (one page, about 10 minutes)
Before you start, remove the Crate Capture device from the set you test with, or start a new set. The device would hold port 47823.

| # | Do | Pass if |
|---|---|---|
| 1 | Install (above). Pick CrateCapture in the Control Surface row | Status bar: **Crate Capture ready on 127.0.0.1:47823** |
| 2 | `make doctor` | The device/port check passes |
| 3 | Stop the transport, click bar 17, drop a tab from Chrome | New last track, clip at bar 17, **Warp off, Loop off** |
| 4 | Drop the same tab again (Retry in the popup) | "Already in the set", no second track |
| 5 | Press **Cmd+Z** once | The whole insert (clip and track) is gone in **one** undo. If it takes two, note it |
| 6 | Play, then drop | Clip lands where Record was pressed. Other tracks unchanged |
| 7 | Arm a track, enable Arrangement Record, play, drop | The popup waits ("waiting for recording"). Stop: the clip lands |
| 8 | Open a different, older set (File ▸ Open) | Status bar shows ready again. A drop works with **no device** in the set |
| 9 | Phone drop (if paired) | Lands like a Chrome drop |
| 10 | Set the Control Surface row to None | Within a second, `curl -s 127.0.0.1:47823/v2/status` fails (engine stopped) |

Report: which steps failed, plus the last 30 `CrateCapture:` lines of `Log.txt` and the tail of `surface.log`.
