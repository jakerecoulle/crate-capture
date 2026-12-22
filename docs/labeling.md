# Labelling your clips

Open **http://127.0.0.1:47823/label** (or click a clip in the extension popup).

## How to label
1. Press **Play** (Space). The clip loops with a click on the beat.
2. Click what you hear: BPM, key, and whether the loud click is on beat 1.
3. Press **Save** (S). The next clip starts.

| Button | Key | Means |
|---|---|---|
| Correct | C / K | The shown BPM or key is right |
| x2 / ÷2 | D / H | Real tempo is double / half |
| Tap | T | Tap 4+ times to the beat |
| Relative | R | Right notes, wrong major/minor |
| No key | N | The clip has no key |
| Downbeat OK / wrong | O / X | Is the loud click on beat 1? |
| Skip | → | Not sure: nothing is saved |

Only your clicks count as labels. Samplette's numbers never do unless you press "Use this".

## Colours
- 🟢 Probably right (checked now and then)
- 🟡 Not sure: please check
- 🔴 Failed or likely wrong: please check

If you get an alert that **a green was wrong**, don't trust greens yet.

Details for engineers: [labeling-internals.md](labeling-internals.md).
