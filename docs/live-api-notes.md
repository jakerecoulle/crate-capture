# Live API notes (device)

What the device relies on in the Live Object Model. Measured in Live 12.4.16/12.4.17 with Max 9.1.5 on macOS.
The v1 notes (warp markers, the analysis colours, the v1 executor contract) are at the `v1-final` tag.

## Engine
- `lom.js` runs in `[v8 lom.js v8]`. It is ES5, so it also loads in legacy `js`.
- Calls that fail print only to the Max console, never to the outlet. When a readback fails, check the console.

## Devices and files
- In Live, `this.patcher.filepath` is the device **folder**, not the `.amxd` file (in Max it is the file).
- **Never hand-write a `"project"` block in an `.amxd`.** It crashed Live with SIGSEGV in `project_deserialize_searchpath`. `device/tools/device_patcher.py` writes none, and a test checks that.
- `.amxd` container: `ampf`, u32 4, `aaaa`, `meta`, u32 4, u32 0, `ptch`, u32 len, then the patcher JSON ending in `\n\0`.
- The script loads from **next to the device**: `device_patcher.py build` copies `src/live/lom.js` to `device/lom.js`. Both files are committed, so a clone works without a build.

## Colours
- Live snaps an RGB `color` to its palette and exposes `color_index`. The flagged-track red `0xFF3636` reads back as index **14** (Live 12.4.16). `reuse_track` accepts either value.

## Threading
- Ops never run inside the caller's stack. `exec` queues the request and a `Task` runs it, so an `exec` sent from an observer callback is safe. Live refuses changes made from notifications.
- Requests run one at a time, in order.

## v2 spikes (#123, Live 12.4.17, 2026-12-29)
- `Track.create_audio_clip(path, beats)` places the clip at exactly `beats`, transport stopped, in both Arrangement and Session view. The returned id is non-zero; the device still finds the clip by diffing `arrangement_clips`.
- New clips come in with `warping = 1` (the Auto-Warp preference). Setting `warping = 0` and `looping = 0` sticks.
- One plain insert (track + clip + warping + looping) is **1 undo step**. `Song.begin_undo_step` is not listed in `info`.
- A 3-minute 48 kHz file inserts in 16 ms. No focus steal and no CPU spike were seen (the focus check was weak: Chrome was not in front).
- **Live selects the new track and scrolls the Arrangement to it.** Accepted behaviour.
- Stopped, after a click at bar 17: `current_song_time` = `start_time` = 64, so a "playhead" drop lands at beat 64.
- Not run (the template set had an armed track): inserts while playing (S1c/S5b) and with Back to Arrangement lit (S1d). The Live gate #128 covers them, along with S6 (snapshot timing) and S7 (Live's `file_path` for a non-ASCII name).
