# Crate Capture: a guide for friends

**Grab any sound playing in Chrome, or record one on your phone, and it lands in your Ableton Live set as a
new audio track at the playhead. It's unwarped and trimmed, ready to chop.**

```
 Chrome tab ──⌃⇧S──┐
                   ├──►  Crate Capture device in Live  ──►  new audio track at the playhead
 Phone (Crate Drop)┘
```

---

## What you need

| | |
|---|---|
| 💻 A Mac | any Mac that runs Live 12 |
| 🎛 Ableton Live 12 | **Suite**, or Standard with the Max for Live add-on |
| 🌐 Google Chrome | for grabbing audio from tabs |
| 🤖 Claude Code | it does the install for you |
| 🔑 Access to the repo | ask the owner to add your GitHub account |
| 📱 A phone (optional) | iPhone or Android, for recording on the go |

---

## Install (about 10 minutes, mostly waiting)

**1. Let Claude do the setup.** Open Claude Code in an empty folder, such as `~/Dev`, and paste this:

> Clone https://github.com/jakerecoulle/crate-capture and install Crate Capture for me by following its
> SETUP.md step by step. Use `make setup RELAY_URL=https://crate-drop.ncllc.workers.dev` so the phone
> works too. Tell me exactly what to click when you need me.

Claude builds everything, then asks you for two things:

**2. Load the extension in Chrome**
1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the folder Claude tells you (it ends in `chrome-mv3`).
4. Pin the Crate Capture icon to the toolbar (the puzzle-piece menu ▸ pin).

**3. Add the device in Live**
1. Drag `CrateCapture.amxd` **from Finder** onto any audio track (or the Main track). Claude tells you
   where the file is.
2. The device should say **"Live is listening"**.
3. Don't move or copy the file: it needs the files next to it.

> 💡 To have it in every new set, add the device to your default template and save it as the default
> (**Settings ▸ File & Folder ▸ Save Current Set as Default**).

Then Claude runs `make doctor` to check everything. ✅

---

## Use it

### From Chrome
1. Play something in a tab (YouTube, Bandcamp, a sample site, anything).
2. Press **⌃⇧S** (Control + Shift + S). The icon shows a red **REC**.
3. Press **⌃⇧S** again to stop.
4. A new track appears in Live at the playhead, named after the tab.

| Live is… | The clip lands… |
|---|---|
| Stopped | at the playhead |
| Playing | exactly where you pressed Record |
| Recording the Arrangement | after you stop recording (it waits) |

- **Max length:** 5 minutes.
- **Silence:** silence at the start and end is trimmed. A completely silent take adds nothing.
- **Undo:** one **⌘Z** removes the whole insert.

### From your phone (Crate Drop)
**Pair once:**
1. In Live, click **Pair a phone** on the device. A QR code opens in your browser.
2. Scan it with your phone camera.
3. **iPhone:** tap **Share ▸ Add to Home Screen**, open **Crate Drop** from your home screen, tap **Pair**
   and scan the QR again.
   **Android:** tap **Install app** when Chrome offers it.

**Every time after:**
1. Open Crate Drop.
2. Tap **Record**, then **Send**. Or tap **Pick a file** for a Voice Memo you saved to Files.
3. The phone shows **"On track 7 · bar 33 ✓"** when it's in Live.

- **Mac asleep or Live closed?** The recording waits safely for up to 7 days, and it drops in the next
  time Live opens with the device.
- **Old recordings:** anything older than 10 minutes waits for you to press **Drop in** on the device, so
  nothing lands in the middle of a session by surprise.

---

## What the messages mean

| You see | Do this |
|---|---|
| **Live didn't answer.** | Close any open dialog in Live, then Retry |
| **That was silent — nothing was added.** | Make sure the tab is actually playing, then record again |
| **Longer than 5:00 — nothing was added.** | Record a shorter clip |
| **Placed, but Live warped it.** | Turn **Warp** off on that clip (your Live settings auto-warp long samples) |
| **Live couldn't place the clip** | Delete the red **"? capture failed"** track, then Retry |
| **Couldn't save the audio (disk full?)** | Free some disk space, then Retry |
| **Your Mac is offline** (phone) | Open Live with the device. The recording drops in by itself |
| **This phone was unpaired** (phone) | Pair again from **Pair a phone** |
| Device says **"Port 47823 busy"** | You have two Crate Capture devices. Delete one |
| **⌃⇧S does nothing** | Another app owns the shortcut. Change it at `chrome://extensions/shortcuts` |

Still stuck? Ask Claude: *"Run make doctor in crate-capture and fix what it finds."* The log at
`~/Library/Application Support/CrateCapture/device.log` tells it what happened.

---

## Privacy

- **Chrome captures** never leave your Mac.
- **Phone recordings** are encrypted on your phone before upload, and only your Mac can decrypt them. The
  server just passes along locked boxes, and it deletes them once they're delivered, or after 7 days.
- **Names and titles** are encrypted too.
- **Revoke a phone** any time with **Revoke** on the Pair page.

---

## Update or remove

- **Update:** ask Claude to *"git pull and make setup in crate-capture"*. Then click the reload arrow on
  Crate Capture in `chrome://extensions`, and re-add the device in Live.
- **Remove:** delete the device from your sets, remove the extension in `chrome://extensions`, and delete
  the `crate-capture` folder. Your captured audio stays in `~/Music/crate-capture/`.
