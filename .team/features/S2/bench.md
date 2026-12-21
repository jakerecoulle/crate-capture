# S2 bench — Live insert + warp spike

Branch `team/s2-live-insert`, kit in `device/spike/`. Date 2026-12-20.

## Status: kit ready, NOT yet run in Live
I could not drive Live: the computer-use access request for Ableton Live timed out with no answer. I did not use other routes (opening the .amxd with `open`, AppleScript) to get around that. **None of the four unknowns is answered yet.** The user's run (README, 8 steps) answers all four.

## Verified here
| What | How | Result |
|---|---|---|
| Fixtures | `uv run --python 3.12 --with numpy --with soundfile python device/spike/make_fixtures.py` + onset check | 120 BPM / 16.75 s, first click at 0.25002 s; 93 BPM / 21.645 s, first click at 0.50002 s (1-sample sine zero crossing) |
| .amxd container format | Parsed Live's bundled `Max Audio Effect.amxd`: `ampf`,u32 4,`aaaa`,`meta`,u32 4,u32 0,`ptch`,u32 len, JSON + `\n\0`. `amxdtype` 1633771873 = 'aaaa'. Our reader round-trips the template's JSON | Header format matches; Live loading our file is **unverified** |
| `insert.js` runs end to end | `node --test device/spike/test/*.test.mjs` (vm context, fake LiveAPI/Task/Dict with deferred `warping`) | 6/6 pass. Detects the accepted form, units, race LOST vs LANDED, loud FAIL when no form works |
| Bug found by the fake | first version never set `warping=1` before probing | fixed (explicit "enable warping" step + check) |
| OSC codec in `s2.py` | encode/decode round trip incl. UTF-8 `·` | ok |

## Still needs the user's run (answers expected)
| Unknown | Look for in `s2-results.log` |
|---|---|
| (a) `create_audio_clip(abs)` | `PASS slot0 has_clip after create_audio_clip` |
| (b) `add_warp_marker` form | `RESULT form A_object / B_json_string / C_json_array / D_dict_name / E_key_values / F_two_floats WORKS` |
| (b) units | `RESULT units: … rejected (out of range => seconds)` or `interpreted as samples` |
| (c) race | `RESULT race: … LANDED` or `LOST`; also `warping read immediately after set=` |
| (d) v8 vs js | `[v8] pong … LiveAPI=yes` and the v8 SUMMARY lines vs the `[js]` ones |
| Grid | `PASS marker beat 0 @ downbeat`, `PASS effective BPM within 0.1%`, plus the user's ear check over 8 bars |

## Known weaknesses / risks in the kit
- If Live rejects the generated .amxd, fallback: new Max Audio Effect in Live › Edit › paste the contents of `S2Spike.maxpat` (File › New from Clipboard in Max) and save next to `insert.js`.
- Removing *all* warp markers may be refused by Live (it may keep 1–2); the log prints pre/post-clear markers, and the beat-0 retry handles a stuck beat-0 marker.
- Live API errors (bad call args) only print to the Max console, not to the log file — the user should also paste red console lines.
- `·` in clip names: if the legacy `js` engine reads the file as non-UTF-8, `clip name` FAILs for `[js]` only; that is itself a finding.
- File logging in `js`/`v8` uses `File` "readwrite"/"write"; if it doesn't create the file, the console copy is the fallback.
