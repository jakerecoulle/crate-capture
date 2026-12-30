# v2 device (Dev B): #125 B1–B4, #123 spikes

| Piece | File | Notes |
|---|---|---|
| Contract | `contracts/drop-v2.md` | pragmatist §1 verbatim + leader rulings (song_beats/X-Drop-At, 202/404, duplicate, arranger_visible, error codes, Host/Origin, retry storage) |
| Spikes | `src/live/spike.js`, `src/node/spike_node.mjs`, `tools/spike_patcher.py` | one device, buttons; report in `~/Library/Application Support/CrateCapture/` |
| B1 server | `src/node/server.mjs` | 127.0.0.1:47823; Host exact; http(s) Origin refused; POST needs chrome-extension Origin; 200 MB cap; PORT_IN_USE |
| B2 ingest | `src/node/ingest.mjs`, `trim.mjs`, `wavio.mjs`, `convert.mjs`, `errors.mjs` | `ingest(drop)` seam (relay.md §7); afconvert for non-WAV; 5:00 cap; trim −60 dBFS + 50 ms; SILENT; atomic write `drops/YYYY-MM/<id>/<name>.wav`; index.json |
| B3 lom.js v2 | `src/live/lom.js` | find_arrangement_clip_by_path, create_audio_track(-1), reuse_track, create_arrangement_clip (beats/playhead, diff-found), set_unwarped (WARP_STUCK), readback (TRACKS_CHANGED), song_status; RECORDING refused pre-mutation; v1 ops deleted |
| Queue + D4 | `ingest.mjs` | FIFO ≥ 250 ms; playing + X-Drop-At → Record beat, else playhead; RECORDING → waiting_for_recording, poll 1 s; LIVE_BUSY after 10 s |
| B4 UI | `src/node/ui.mjs`, `tools/device_patcher.py`, `CrateCapture.amxd`, `lom.js` | status / activity / waiting (+ Drop in) / "Phone: coming soon"; .amxd and lom.js committed (clone works, D11) |
| Fakes | `test/lom/fake_lom.mjs`, `test/fake_device.mjs` | fake_device = real server+ingest+lom.js on FakeLive, for Dev A's e2e |

Tests: `cd device && node --test $(find test -name '*.test.mjs')` (57).
