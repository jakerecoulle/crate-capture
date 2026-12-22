# M1 Live check (leader, ~10 min)

Setup: service from this branch, CrateCapture device on any track. Make the WAVs (silent, no playback):
`cd service && uv run --frozen python -c "import sys;sys.path[:0]=['tests/integration/pipeline','tests'];import soundfile as sf;from m1_helpers import CASES,accented;[sf.write(f'/tmp/m1_{c.name}.wav',accented(c)[0],48000) for c in CASES if c.name in('click_90','click_120','click_174')]"`
then capture or `POST /v1/captures` each one as usual (10–50 s region).

1. New empty Live set, tempo **120**.
2. Insert the three clips: 90, 120, 174 BPM click WAVs.

| Clip | Expect name / colour | Expect in the clip view |
|---|---|---|
| 120 | `120 BPM` green (or `120 BPM?` yellow if the downbeat is unsure) | Warp on. Loop on. Start marker = loop start at the first accented click (`?`: first click). Loop end 16 bars later (17.1.1). |
| 174 | `174 BPM` green / `174 BPM?` | Same: loop on, 16 bars, plays in time at 120 (stretched). |
| 90 | `90 BPM (or 180)` **yellow** (octave-only doubt, leader ruling) | Warp on at **90** (set is 120; nearer than 180). Loop on, an **even** bar count (8 bars → loop end 9.1.1). If the analysis adds another doubt (e.g. `PHASE_JUMPS`, as the real model did on the bench), it is `90 BPM? (180)` and **loop off**, start at the file start: nothing cut. |

Look for:
- Loop the 120 and 174 clips with the metronome on: clicks land on the grid, no drift over 16 bars; the loop point is seamless (no half beat).
- 1.1.1 sits on a click (the downbeat if not `?`). No key anywhere: not in the name, not in the device panel.
- Readback: device shows `inserted` (not `WARP_FAILED`). If any clip is red `!` with `WARP_FAILED`, copy the device log line (`region` checks) – likely Live refused a negative start marker on the 90 clip.
- Optional octave check: set the tempo to 170 and insert the 90 clip again in a fresh set: it should warp at 180 (loop end 17.1.1), same loop in seconds.
- Track count +3, nothing else in the set changed, tempo still 120.
