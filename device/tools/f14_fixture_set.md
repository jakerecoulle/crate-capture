# F14 fixture set: the manual Live recipe (ruling A10)

The leader runs this. **New, unsaved Live sets only** (File > New Live Set). Never open a saved project.
Close every set without saving. Audio comes only from `device/fixtures/` or files generated below.
Do not touch the Ableton user folders or preferences. Each row is signed in `device/SELFTEST.md` with "set: new, unsaved".

## Prepare (terminal, repo root)
```
python3 device/fixtures/make_fixtures.py                 # click WAVs + manifest.json
python3 device/tools/f14_patcher.py check                # must print "f14 patcher OK"
python3 device/tools/f14_patcher.py install              # writes device/CrateCapture.amxd (+ lom.js, observe.js next to it)
git hash-object device/CrateCapture.amxd                 # build hash for the table
# service on a throwaway HOME (stub or F12 pipeline), port as in the F6 test docs:
export TMPHOME=$(mktemp -d); HOME=$TMPHOME uv run --project service crate-capture serve   # or the F15 dev command
```
Make the 4-minute click file for L17 in a temp folder (not your music):
`python3 -c "import wave,struct,math;w=wave.open('/tmp/click4min.wav','wb');w.setnchannels(1);w.setsampwidth(2);w.setframerate(44100);[w.writeframes(struct.pack('<h',int(20000*math.sin(i/5)) if i%22050<400 else 0)) for i in range(44100*240)];w.close()"`

## First checks on load (note the result in the table)
- **L14a** Drag `device/CrateCapture.amxd` from Finder onto the Master track of the new set. Max console: `panel f14-1 attached`, no red lines.
- **L14b** node.script finds `node_main.mjs` next to the .amxd (the device holds no absolute path; `install` puts the .amxd in `device/`, beside `node_main.mjs`, `src/node/`, `lom.js`, `observe.js`). If not found: report it; F15 must then copy `src/node` + `node_main.mjs` beside the installed .amxd (F15 interface item).
- **L14c** node.script's right outlet sends `running 1` (the supervisor depends on that message name).

## Rows
| Row | Steps | Expect |
|---|---|---|
| L15 Apply (T80) | Tempo 120. New audio track, drag `device/fixtures/click_120bpm_lead0.25s.wav` into slot 1. Select the clip. | Result within 60 s; the panel shows name, level, reasons. Apply: readback OK, 2 markers, clip name = the result name. Select another clip while analysing: the panel says the result is for the first clip and Apply is off. |
| L16 Idempotent (T81) | Apply again. | No new markers, no name drift (no `? ?`). |
| L17 4-minute file (T82) | Drag `/tmp/click4min.wav` onto a new track, select it. | Result within 60 s. |
| L18 Drop (T83) | Drop a fixture WAV on the drop area. | Result shown; the set is unchanged (no track, no clip). Drop 3 files: "first audio file of 3". |
| L19 MIDI (T84) | New MIDI track, empty MIDI clip, select it. | "cannot analyze: this is a MIDI clip". Also: an audio clip recorded but not saved -> red UNSAVED_CLIP. |
| L20 > 2 markers (T85) | Add a third warp marker by hand on the L15 clip, Apply. | Prompt "Replace your warp markers?". No (or wait 30 s): nothing changes. Yes: replaced. Cmd-Z restores. |
| L21 Yellow and red (T86) | Upload a fixture capture to the tmp-HOME service (yellow, then red). | Listed in Needs review, red first; red also gives the notification (F13) and the badge (F9). |
| L22 Audit (T87) | Calibrating service; a capture whose id tail hex % 5 == 0. | Listed under Audit; "Confirm both" posts `source=audit`; it leaves the list. Answer x2 on another: red "A green was wrong" banner until "Got it". |
| L23 Inbox (T88) | Quit Live, make 3 captures, reopen a new set with the device. | Inbox shows them; Insert one, Insert all (rest), Dismiss one yellow: it stays in Needs review. |
| L24 Node killed (T89) | `pkill -f node_main.mjs` (only the device's node process). | Status shows restarting; back within ~10 s; a capture made meanwhile arrives once. Kill 6 times in 5 min: "click to restart"; Restart Node works. |
| L25 Orphan (T90) | Hard to force in Live; skip unless an executor timeout happens. | A failed insert leaves a red `? capture failed` track; nothing deleted. |
| L26 Guardrails (T91) | After all rows. | Other tracks, tempo, transport unchanged; the set was never saved by the device. |
| L27 Disk safety (T92) | `touch $TMPDIR/f14-marker` before; after, a read-only `find` of the Ableton Music and Preferences folders with `-newer $TMPDIR/f14-marker`. | Nothing listed. |
| L28 Legend | Click the "i" button. | "What the colors mean" with the five lines; click again hides it. |
| L29 Lease (F6b) | With F6b merged: remove the device and add it again (Node restart). | First insert < 10 s after restart; "waiting for lease" shows rarely, and only with a countdown. |

## Known gaps for the leader to note
- Button enable states are rendered (`panel button <name> 0|1`) but the generated patcher only prints them; Node refuses disabled actions itself. Wiring them to the textbuttons is a follow-up after the Live look.
- Region units: observe.js assumes start/end markers are seconds for an unwarped clip and beats for a warped one (L15/L17 check the shown "region ... s" line).
