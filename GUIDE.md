# Crate Capture: user guide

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
| 📱 A phone (optional) | iPhone or Android, for recording on the go |

---

## Install (about 5 minutes, no Terminal)

**1. Download it**
1. Download the zip from **[the latest release](https://github.com/jakerecoulle/crate-capture/releases/latest)**
   and unzip it.
2. Move the **Crate Capture** folder out of Downloads into your **Music** folder (`~/Music/Crate Capture`).
   Keep the files inside together.

**2. Load the extension in Chrome**
1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick **Music ▸ Crate Capture ▸ Chrome Extension**.
4. Pin the Crate Capture icon to the toolbar (the puzzle-piece menu ▸ pin).

**3. Add the device in Live**
1. In Live's browser, under **Places**, click **Add Folder…** and pick **Music ▸ Crate Capture**. Now it is
   always in Live's sidebar.
2. Drag **Ableton Device ▸ CrateCapture.amxd** from there onto any audio track (or the Main track).
3. The device should say **"Live is listening"**.

> 💡 **Have it in every new set:** open a fresh set, put the device on a track (or the Main track), then choose
> **Settings ▸ File & Folder ▸ Save Current Set as Default**. Sets you already have still need it added once.

Don't copy the device into Ableton's User Library: it needs its files next to it, and the Places folder
keeps updates simple. **Start Here.html** in the folder has the same steps, offline.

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
- **Undo:** **⌘Z** removes the insert. If Live's *Auto-Warp Long Samples* preference is on, press it twice: the first undo only turns warping back on. (Live records the "warping off" change as its own undo step, and its API can't group the two.)

### From your phone (Crate Drop)
It works out of the box. **Pair once:**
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

### From any Mac app
**Mac Capture.app** records the sound of one app (Spotify, Music, a browser, anything) on macOS 13 or later.

**Set up once:**
1. Drag **Mac Capture.app** from the Crate Capture folder to **Applications**.
2. Open it. It isn't notarised, so macOS stops it the first time:
   - **macOS 13–14:** right-click it ▸ **Open** ▸ **Open**.
   - **macOS 15 and later:** double-click it, click **Done**, then go to **System Settings ▸ Privacy & Security**,
     click **Open Anyway** next to "Mac Capture was blocked", and enter your password.
3. The first time you record, macOS asks for **Screen & System Audio Recording**. Turn on **Mac Capture**, then
   quit it (menu bar ▸ Quit) and open it again. It only records sound, never your screen.

**Every time after:**
1. Click the app that's playing, press **⌃⌥S** (Control + Option + S). The menu bar shows a red dot and a timer.
2. Press **⌃⌥S** again to stop. The menu says **In Live: track 7, bar 33**.
3. To record an app in the background, use the menu bar ▸ **Record app ▸** and pick it.

- Same rules as Chrome: up to 5:00, silence trimmed, lands at the playhead or where you pressed Record.
- **Live closed?** The take waits and drops in when Live opens (for 10 minutes; after that, **Not in Live yet ▸
  Send to Live**).
- **After updating Mac Capture** macOS may ask for the permission again.
- Built from source (`make mac-capture`) it opens with no warning.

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
| **Mac Capture needs permission to record app audio** | System Settings ▸ Privacy & Security ▸ Screen & System Audio Recording: turn on Mac Capture, then reopen it |
| **Crate Capture in Live hasn't started on this Mac yet** (Mac Capture) | Open Live with the latest device on a track once, then Send again |
| **⌃⌥S is taken by another app** (Mac Capture) | Use the menu bar ▸ **Record the app in front** |

Something wrong? Press **Report a problem** (on the device, in the Chrome popup or in the phone app).

---

## Privacy

- **Chrome captures** never leave your Mac.
- **Mac Capture** records only between ⌃⌥S and ⌃⌥S (the red dot), only the app you picked, and sends it only to
  Live on this Mac.
- **Phone recordings** are encrypted on your phone before upload, and only your Mac can decrypt them. The
  server just passes along locked boxes, and it deletes them once they're delivered, or after 7 days.
- **Names and titles** are encrypted too.
- **Revoke a phone** any time with **Revoke** on the Pair page.

---

## Updating

When a new version is out, the device's status line says **Update available: v2.3.0** and the Chrome popup
shows **Update available (v2.3.0) — Download**. The phone app updates itself.

1. **Download** the zip from [the latest release](https://github.com/jakerecoulle/crate-capture/releases/latest).
2. **Replace** the folder in `~/Music/Crate Capture` with the new one. Live's browser keeps working because
   the path stays the same.
3. **Reload** Crate Capture in `chrome://extensions` (the round arrow), then remove the device in Live and add
   it again (or reopen the set).

The device asks GitHub for the latest release when it starts and once a day after that, with no account and
no tracking. If you're offline it just says nothing. To turn it off, put `{"update_check": false}` in
`~/Library/Application Support/CrateCapture/config.json` and re-add the device.

---

## Remove

- **Remove:** delete the device from your sets, remove the extension in `chrome://extensions`, remove the
  folder from Places, and delete `~/Music/Crate Capture`. Your captured audio stays in `~/Music/crate-capture/`.
- **No phone?** Put `{"relay_url": "off"}` in `~/Library/Application Support/CrateCapture/config.json` and
  re-add the device.

---

## For developers

To build from source instead, clone the repo and follow [SETUP.md](SETUP.md) (`make setup`, then
`make doctor`). Claude Code can do it for you:

> Clone https://github.com/jakerecoulle/crate-capture and install Crate Capture for me by following its
> SETUP.md step by step. Tell me exactly what to click when you need me.
