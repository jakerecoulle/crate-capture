# crate-capture

## Installing (D11)
If you are asked to install or set up Crate Capture, follow [SETUP.md](SETUP.md) step by step: `make setup`,
the human loads the extension and drags the device, then `make doctor`. Check each step's **Success** line.

Rules:
- Never write to, copy into or list Ableton's own folders (the Live User Library, Live's preferences). The device
  is used straight from `device/` in this repo.
- Never put key-shaped strings, personal paths or usernames in committed files.
- Tests use ports 47893–47911 only; 47823 belongs to the real device. Tests never make sound (`--mute-audio`).

## Developing
- `make test` (node + vitest) and `make e2e`. CI runs the same on ubuntu (`.github/workflows/ci.yml`).
- The HTTP contract is `contracts/drop-v2.md`; change it only with the leader.
- `device/CrateCapture.amxd` and `device/lom.js` are built by `make device` and committed; a test checks they
  match the builder.
