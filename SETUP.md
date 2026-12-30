# SETUP — install Crate Capture from source (for developers and Claude Code agents)

Most people install from the release zip instead: see [GUIDE.md](GUIDE.md#install-about-5-minutes-no-terminal)
(download, load in Chrome, add to Live). This file builds everything from a clone.

Crate Capture records what a Chrome tab plays and drops it into Ableton Live as a new audio track, at the
playhead. Two parts: a Chrome extension (loaded unpacked) and a Max for Live device (`.amxd`) on any track.
There is no server to install: the device itself listens on `127.0.0.1:47823` while Live is open.

**Agent rules for this install**
- Run every command from the repo root (the folder holding this file).
- Never write to, copy into or list Ableton's own folders (the Live User Library, Live's preferences). The
  device is used straight from this repo. Takes are saved to `~/Music/crate-capture/`; nothing else is written.
- Some steps need the human (Chrome and Live clicks). Say exactly what to click, then wait for them.
- After each step, check the **Success** line. If it does not match, go to [Troubleshooting](#troubleshooting).

## 1. Check the prerequisites

| Need | Why | Check |
|---|---|---|
| macOS | Live, Chrome and the device's audio conversion (`afconvert`) | `uname` prints `Darwin` |
| Ableton Live 12 **Suite** (or Standard + Max for Live) | runs the `.amxd` device | `ls /Applications \| grep -i "ableton live 12"` |
| Google Chrome | the extension | `ls /Applications \| grep -i "google chrome"` |
| Node.js **22.12 or newer** | builds the extension (Live uses its own Node for the device) | `node --version` |
| git, make | clone and build | `git --version && make --version` |
| python3 3.9+ (optional) | rebuilds the `.amxd`; without it the committed one is used | `python3 --version` |

If Node is missing or older than 22.12: `brew install node` (or ask the human to install it from nodejs.org).

**Success:** `node --version` prints `v22.12` or higher, and both apps are listed.

## 2. Build

```bash
make setup
```

It checks Node, runs `npm ci` and `wxt build` in `extension/`, rebuilds `device/CrateCapture.amxd`, then prints
the two paths the human needs. It takes under a minute (most of it is `npm ci`).

**Success:** the output ends with `SETUP OK. Two things only a human can do:`, then a
`.../extension/.output/chrome-mv3` folder, an `Expected extension id:` of 32 letters a–p, and a
`.../device/CrateCapture.amxd` path. Keep these three values for steps 3–4.

`git status` may show nothing changed: the rebuilt `.amxd` is byte-identical to the committed one.

## 3. Human: load the extension in Chrome

Tell the human, using the folder printed by `make setup`:

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `.../extension/.output/chrome-mv3` folder.
   (In the file picker, ⌘⇧G and paste the path.)
4. Read me the **ID** under "crate-capture".

Then run, with the ID they read out:

```bash
make doctor-offline EXT_ID=<the id>
```

**Success:** the `extension id` line is `PASS … (matches Chrome)` and the output ends with `DOCTOR OK`.
`EXT_ID_OTHER_FOLDER` means Chrome loaded a different folder: see Troubleshooting.

## 4. Human: put the device on a track in Live

Tell the human, using the `.amxd` path printed by `make setup`:

1. Open Ableton Live 12 (any set; a new empty set is fine).
2. In Finder, open the folder `.../device/` and drag **CrateCapture.amxd** onto any **audio track** (or the
   Master track). Drag it from the repo; do not move or copy the file: it loads `node_main.mjs` and `lom.js`
   from next to itself.
3. Tell me what the device panel says.

**Success:** after a few seconds the device panel says `Live is listening · <tempo> BPM · bar <n>`.

## 5. Check everything

With Live open and the device on a track:

```bash
make doctor
```

**Success:** every line is `PASS` (a `WARN` for Chrome or Live detection is fine if the apps live elsewhere),
the `device port` line reads `device 2.x.x, Live at <tempo> BPM, bar <n>`, and the last line is `DOCTOR OK`.
The exit code is 0.

## 6. Human: first drop

Tell the human:

1. In Chrome, open any tab that plays audio (a YouTube video, a Samplette sample) and press play.
2. Press **⌃⇧S** (Control-Shift-S) in that tab. The Crate Capture toolbar icon gets a red `REC` badge, and
   its popup shows `Recording… 0:01`. (Or click the toolbar icon, then the record button.)
3. After a few seconds press **⌃⇧S** again to stop.
4. Within about a second the popup says `On track <N> at bar <B>`, and Live has a new audio track at the end
   of the set with the clip on it, unwarped. If Live shows the Session view, press Tab to see it.

**Success:** a new track named after the tab, holding the clip, at the playhead (or where the song was when
Record was pressed, if Live was playing). The WAV is in `~/Music/crate-capture/`.

Done. To update later: `git pull && make setup`, then in `chrome://extensions` click the reload arrow on
crate-capture. Live picks up a new device when the set is reopened (or remove and re-add the device).

## Phone

Record on a phone and it drops into Live at the playhead. It works with no setup: when `config.json` has no
`relay_url`, the device uses the Crate Capture relay (`https://crate-drop.ncllc.workers.dev`) and the panel says
`Phone: tap Pair a phone`.

1. Human: click **Pair a phone** on the device. The browser opens `http://127.0.0.1:47823/pair` with a QR code.
   Point the phone's camera at it, open the link, then Add to Home Screen.
   **Success:** the panel shows `Phone: <name> paired ✓`, then `Phone: connected · 1 phone`.
2. Run `make doctor`. **Success:** `PASS  phone relay … (default) answers; this Mac is registered`.

Another relay (your own Worker, see `cloud/DEPLOY.md`): `make setup RELAY_URL=https://<name>.workers.dev`.
Turn the phone off: `make setup RELAY_URL=off` (writes `"relay_url": "off"`). Back to the default:
`node scripts/setup/relay_url.mjs none`. Each writes only `~/Library/Application Support/CrateCapture/config.json`;
remove and re-add the device in Live afterwards (it reads the setting when it loads).

The phone's audio is encrypted on the phone; the key lives only on the phone and in `cloud.json` (mode 600) on
this Mac. To unpair a phone, use **Revoke** on the pair page. **Reset cloud link** unpairs every phone and
makes a new key (use it if a phone or this Mac is lost).

## Troubleshooting

`make doctor` prints a `[CODE]` and a `fix:` line on every non-PASS check. The popup shows the device's
message and fix for drop errors. Look the code up here.

### Codes from `make doctor` / `make setup`

| Code | What it means | Fix |
|---|---|---|
| `NODE_OLD` | Node is older than 22.12 | `brew install node` (or `brew upgrade node`), open a new shell, `make setup` |
| `EXT_NOT_BUILT` | `extension/.output/chrome-mv3` is missing or incomplete | `make setup`. If `npm ci` fails, delete `extension/node_modules` and retry |
| `DEVICE_FILES` | a device file is missing, or `device/lom.js` differs from `device/src/live/lom.js` | `git checkout -- device && make setup` |
| `EXT_ID_FORMAT` | the `EXT_ID` you passed is not 32 letters a–p | Copy the ID again from `chrome://extensions` (Developer mode on) |
| `EXT_ID_OTHER_FOLDER` | Chrome loaded another copy of the extension | In `chrome://extensions` remove crate-capture, then Load unpacked the folder `make setup` printed |
| `CONFIG_BAD` | `~/Library/Application Support/CrateCapture/config.json` is not valid, or its `relay_url` is not a URL or `"off"` | Fix it or delete it (it is optional) |
| `FORBIDDEN` | `config.json` has an `allowed_origins` list without this extension | Add `"chrome-extension://<id>"` to it, or delete the file |
| `OFFLINE` | nothing answers on `127.0.0.1:47823` | Open Live and put the device on a track (step 4). Check the device panel's message |
| `API_MISMATCH` | something else answers on 47823 | `lsof -nP -iTCP:47823 -sTCP:LISTEN` shows who. Quit it (see `V1_SERVICE`) |
| `LIVE_BUSY` | the device is loaded but Live has not answered for 5 s | Close any open dialog in Live; wait for the set to finish loading |
| `V1_SERVICE` | the retired v1 Python service is still installed and holds 47823 | `launchctl bootout gui/$(id -u)/com.cratecapture.service` then delete `~/Library/LaunchAgents/com.cratecapture.service.plist` |
| `RELAY_OFFLINE` | the relay does not answer | Check the Mac is online; if `config.json` sets `relay_url`, check the URL (or remove it for the default relay) |
| `CLOUD_MODE` | `cloud.json` can be read by other users | `chmod 600 ~/Library/Application\ Support/CrateCapture/cloud.json` |
| `CLOUD_OTHER_RELAY`, `CLOUD_BAD` | `cloud.json` is for another relay, or incomplete | Press **Pair a phone** on the device; it registers this Mac again |
| `NO_CHROME`, `NO_LIVE`, `NO_M4L` | the app was not found in `/Applications`, or Live is not Suite | Install it; ignore the WARN if it is installed elsewhere |

### Messages on the device panel

| Panel says | Fix |
|---|---|
| `Port 47823 busy: another Crate Capture or app. Run make doctor.` | Keep one Crate Capture device in the set (delete the extra). Otherwise run `make doctor` and follow `API_MISMATCH` / `V1_SERVICE` |
| `Listening on 127.0.0.1:47823 · waiting for Live…` stays | Live is busy or a dialog is open; close it |
| `Couldn't start: …` | Remove and re-add the device; if it repeats, report the message |
| `Phone: not set up` | `config.json` has `"relay_url": "off"` (or a bad URL). See [Phone](#phone) |
| `Phone: offline (retrying)` | The Mac can't reach the relay; it retries every minute at most. Phone drops wait on the relay (7 days) |
| `Phone: linked to another Crate Capture (retrying)` | Two devices are in open sets on this Mac; keep one |
| `Phone: needs a newer Max (Node 22)` | Max's Node has no WebSocket; update Live/Max |

### Drop error codes (the popup shows the message and the fix)

| Code | Message | Fix |
|---|---|---|
| `OFFLINE` | Live isn't listening | Open Live and add Crate Capture to any track |
| `SILENT` | That was silent — nothing was added to Live. | Check the tab is playing (and not muted), then record again |
| `TOO_LONG` | Longer than 5:00 — nothing was added. | Record a shorter clip (silence at the ends does not count) |
| `TOO_LARGE` | Over 200 MB | Record a shorter clip |
| `DISK` | Couldn't save the audio on this Mac (disk full?). | Free disk space, then Retry |
| `LIVE_BUSY` / `TIMEOUT` | Live didn't answer. | Close any open dialog in Live, then Retry |
| `RECORDING_TOO_LONG` | Live was recording for over an hour. | Stop recording in Live, then Retry |
| `WARP_STUCK` | Placed, but Live warped it. | Turn Warp off in the clip |
| `CLIP_CREATE_FAILED` | Live couldn't place the clip. | The empty track is flagged `? capture failed`; delete it, then Retry |
| `TRACKS_CHANGED` | Something unexpected changed in your set. | Check Undo in Live |
| `LIVE_ERROR` | Live refused the insert. | Retry; if it repeats, report the message |
| `BAD_AUDIO` | Couldn't read that audio. | Record again; if it repeats, report it |
| `FORBIDDEN` | Live didn't accept this browser. | See `FORBIDDEN` above; reload the extension |
| `BAD_REQUEST` / `API_MISMATCH` | The device and the extension do not match | `git pull && make setup`, reload the extension, re-add the device |
| `NOT_FOUND` | Live lost track of this take. | Send it again (Retry) |

A take that did not reach Live is kept in the extension: the popup offers **Retry**, **Save WAV** and
**Discard**. Nothing is lost while the popup lists it.

### Other

- **⌃⇧S does nothing:** another extension or app owns the shortcut. Set it in `chrome://extensions/shortcuts`
  ("Record / Stop this tab"), or use the toolbar icon.
- **Live is playing and the clip lands at the wrong bar:** it lands where the song was when Record was pressed.
  Stopped transport: at the playhead.
- **A take older than 10 minutes** is not dropped on its own: click **Drop in** in the popup or on the device panel.

## For developers

```bash
make test        # device + setup node tests, extension vitest
make e2e         # extension e2e: headless Chromium, muted, fake device on ports 47893–47911
make release     # dist/CrateCapture-<version>.zip + .sha256 (version from the VERSION file)
make release-check  # unzip it in a temp dir, quarantine it, run its device on port 47909 with a fake Live
make help        # every target
```

Releases: bump `VERSION` and `DEVICE_VERSION` in `device/src/node/device.mjs` together (a test checks), then push a
tag `vX.Y.Z`. `.github/workflows/release.yml` runs the tests, builds and checks the zip, and publishes it with a
`.sha256` on the GitHub Release.

The HTTP contract between the two parts is `contracts/drop-v2.md`.
