# v2 implementation — "Drop it in Live" (leader synthesis, 2026-12-29)

**Base design:** `draft-pragmatist.md` (revised), which already merges the robustness and skeptic critiques. That doc is the spec: its contract, components, states, failure table, build plan and tests. This file records only the leader's decisions on top of it.

## Decisions (leader)
| # | Decision | Why |
|---|---|---|
| D1 | Retire the Python service and all analysis (BPM, key, grid). Tag `v1-final` and remove the code from the tree. User data is untouched. | All 3 architects agree. One process fewer; the non-goals cover it. |
| D2 | The M4L device's Node side is the only local server (127.0.0.1:47823, Host/Origin checks). | Simplest path. "Live not open" and "device not loaded" become one honest message. |
| D3 | Insert = new audio track at the END, `create_audio_clip` at the position rule, `warping=0` and `looping=0` with readback. No colour, no rename op (the file name is the clip name). | R3, plus fewer undo steps (skeptic). |
| D4 | Position: Live stopped → the playhead at insert time. Live playing → the song position when the user pressed Record. Arrangement recording → wait. | Skeptic K1: it lands where the user was. |
| D5 | Drops more than 10 min old wait for a "Drop in" click. | Last week's memo never lands in tonight's set. |
| D6 | Max length 5:00. Trim head and tail below −60 dBFS with 50 ms of pad. A fully silent clip inserts nothing and gives a loud message. | R1. |
| D7 | On a failed insert, flag our own empty track and never delete. | Safety, matching F14. |
| D8 | (revised) Iteration 2 = cloud relay per `relay.md`: Cloudflare Workers + one Durable Object per Mac, phone PWA, QR pairing, E2E encryption. Iteration 1 ships NO cloud code, only the source-agnostic `ingest()`. Accounts, Web Store and domain wait for the user. | User: must work for other people; sync folders rejected. |
| D9 | Spikes S1–S5 (`draft-skeptic.md` §4) run FIRST in a new empty set (muted, never saved). If S1 fails, re-plan before building. | The biggest unknown is the Live 12.4.17 API behaviour. |
| D11 | Distribution: no Chrome Web Store for now. Friends clone the repo and have THEIR Claude build and install it. Ship `SETUP.md` (plus a CLAUDE.md section) written for a Claude agent: prerequisites, build the extension, load it unpacked, install the .amxd, a self-test, and troubleshooting. One `make setup` / `make doctor`. Setup must never touch Ableton user folders without the user. | User 2026-12-29. Saves $5 and the review; Claude-run setup is the install path. |
| D10 | UI is the popup per `mockups.html` (dark hardware, amber accent). | The designer's draft; the user can redirect. |

## Build
Two developers in parallel after day 0 (contract freeze plus fakes), per pragmatist §7 (Dev A extension, Dev B device), then the joint Live gate L1–L9. One reviewer, and assurance at the end. CI runs Node and extension tests only.
