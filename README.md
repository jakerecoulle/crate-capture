# Crate Capture

Website: https://jakerecoulle.github.io/crate-capture/

**Grab any sound playing in Chrome, or record one on your phone, and it lands in your Ableton Live set as a new
audio track at the playhead. It's unwarped and trimmed, ready to chop.**

```
 Chrome tab ──⌃⇧S──┐
                   ├──►  Crate Capture device in Live  ──►  new audio track at the playhead
 Phone (Crate Drop)┘
```

- **One key:** ⌃⇧S starts recording a tab, ⌃⇧S again stops it, and the clip is in your set.
- **Lands where you expect:** at the playhead, or exactly where you hit record if Live is playing. One ⌘Z undoes it.
- **Phone to Live:** an installable web app. Record, tap Send, and it appears in Live. Recordings are end-to-end
  encrypted and wait up to 7 days if your Mac is asleep.
- **Private:** Chrome captures never leave your Mac. The relay only ever sees encrypted chunks.

## Install

You need a Mac, Ableton Live 12 Suite (or Standard + Max for Live), and Chrome. No Terminal.

1. **Download** the zip from [the latest release](https://github.com/jakerecoulle/crate-capture/releases/latest),
   unzip it, and move the **Crate Capture** folder to your Music folder.
2. **Chrome:** in `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick
   **Crate Capture ▸ Chrome Extension**.
3. **Live:** in the browser under **Places**, click **Add Folder…** and pick **Crate Capture**. Drag
   **Ableton Device ▸ CrateCapture.amxd** onto a track.

The phone works out of the box. **[Read the user guide →](GUIDE.md)** It covers use, the phone, and what every
message means.

## Capture from any app

**Mac Capture.app** (in the zip, macOS 13+) records any Mac app: Spotify, Music, a browser, anything. Press
**⌃⌥S** in the app, press it again to stop, and the clip lands in Live like a Chrome capture. It's not notarised, so
the first open needs **Open Anyway** once, then allow **Screen & System Audio Recording**. Steps for each macOS:
[GUIDE.md](GUIDE.md#from-any-mac-app). Or build it yourself with `make mac-capture`. Design: [docs/mac-capture.md](docs/mac-capture.md).

## How it works

![How Crate Capture gets audio into Live: Chrome tab to extension to the Max for Live device over localhost, and phone to an encrypted Cloudflare relay to the device over a WebSocket, then the Live Object Model adds a new track at the playhead](docs/architecture.svg)

<details><summary>Text version</summary>

```
Chrome extension ──HTTP (localhost)──► Max for Live device ──Live Object Model──► new track + clip
   (records tab)                        (Node server, trim)     (lom.js, Max v8)

Phone web app ──E2E-encrypted chunks──► Cloudflare Worker + Durable Object ──WebSocket──► device
```

</details>

| Path | What |
|---|---|
| `extension/` | Chrome MV3 extension (WXT, TypeScript): tab capture, an outbox, and a popup with status |
| `device/` | Max for Live device: a Node server on `127.0.0.1:47823`, silence trim, and `lom.js`, which inserts the clip through the Live Object Model |
| `cloud/` | Relay: a Cloudflare Worker with one Durable Object mailbox per Mac. It has rate limits and caps, and serves the phone app |
| `mac/` | Mac Capture: a Swift menu-bar app that records one app with ScreenCaptureKit and sends it to the device |
| `phone/` | Installable web app (PWA): QR pairing, recording, AES-256-GCM encryption, and chunked upload |
| `contracts/` | The HTTP and relay contracts, with every error code |
| `docs/` | The user guide page, Live API notes, the architecture diagram, and [how this was built](docs/how-it-was-built.md) |
| `site/` | The landing page, deployed to GitHub Pages by `.github/workflows/pages.yml` |

## For developers

To build from source: clone this repo, run `make setup`, and follow [SETUP.md](SETUP.md). Or ask Claude Code to
*"install Crate Capture by following SETUP.md"*.

```bash
make test       # device + setup node tests, extension vitest
make e2e        # extension e2e (headless Chromium, muted, fake device)
make cloud-test # relay tests (workerd)
make mac-test   # Mac Capture swift tests (needs Xcode); make mac-capture builds the .app
make release    # dist/CrateCapture-<version>.zip, then make release-check runs the zip's device
make help
```

Tests never make sound and use ports 47893–47911. CI runs the same targets on Ubuntu. Pushing a tag like
`v2.1.0` builds the zip and publishes it on GitHub Releases (`.github/workflows/release.yml`).

## How it was built

This was built by a team of AI agents that I directed as the project lead. Architects debated the design, developer
pairs built and peer-reviewed each feature, and QA agents gated every merge. The planning, debates and reviews are
in [`.team/`](.team) and the issues. The full story is in [docs/how-it-was-built.md](docs/how-it-was-built.md).

## License

[MIT](LICENSE)
