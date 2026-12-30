# crate-capture

**New here? Read the [friends' guide](GUIDE.md).** Agents installing it: follow [SETUP.md](SETUP.md).


Record what a Chrome tab plays and drop it into Ableton Live: a new audio track at the end of the set, the clip
unwarped, at the playhead. Press ⌃⇧S to record, ⌃⇧S to stop.

**Install:** follow [SETUP.md](SETUP.md) (written so a Claude Code agent can run it): `make setup`, two clicks
for the human, then `make doctor`.

## Layout

| Path | What |
|---|---|
| `extension/` | Chrome MV3 extension (WXT): records the tab, keeps an outbox, POSTs the take to the device |
| `device/` | Max for Live device: Node server on `127.0.0.1:47823`, trim, and `lom.js` inserting the clip |
| `contracts/drop-v2.md` | The HTTP contract between the two, with every error code |
| `scripts/setup/` | `make setup` / `make doctor` |
| `docs/live-api-notes.md` | What the device relies on in Live's object model |

The v1 Python service (BPM/key analysis) was retired in v2; its code is at the `v1-final` tag.

## Develop

```bash
make test     # device + setup node tests, extension vitest
make e2e      # extension e2e (headless Chromium, muted, fake device)
make help
```

Team workspace: `.team/`.
