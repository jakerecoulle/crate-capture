# Chrome capture: 5-minute checklist

Just tell Claude the numbers that passed or failed, e.g. "2–5 ok, 6 failed". Claude ticks the boxes.

**Setup (1 min)**
- [x] 1. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**, and pick this folder:
      **Dev › crate-capture › CrateCapture-Chrome** (full path: `/Users/me/Dev/crate-capture/CrateCapture-Chrome`).
      Tip: in the picker, press **⌘⇧G** and paste that path. ✅ It loads with no red errors.

**Shortcut:** open `chrome://extensions/shortcuts` and check that *Mark in / out* is **⌃⇧S** (Control-Shift-S). Chrome on Mac refuses Option (⌥) shortcuts.

**On samplette.io**
- [ ] 2. **Reload the samplette.io tab** (the extension only reads tabs opened after it was loaded). Play a sample. Press **⌃⇧S** (Control-Shift-S) on that tab. Open the popup: ✅ the top line says **Armed: "<sample title>" (samplette.io)** and **Input: receiving audio** within 1 s (a red `CAPTURE_NO_INPUT` means the capture hears nothing: tell Claude the popup's Input line). ✅ While marking, the badge shows red **REC** and the popup's top line says **● Recording: … 0:05**. Wait about 5 s, then press **⌃⇧S** again. ✅ The popup lists a new capture.
- [ ] 3. In the popup, click **Download WAV** and play the file. ✅ It's the part you marked, and it ends close to your second press.
- [ ] 4. While capturing, did the tab keep playing normally? ✅ No echo, no drop in volume.
- [ ] 5. In the popup, click **Save last 30 s** (a single ⌃⇧S press only sets a start mark; nothing is saved until the second press). ✅ You get the last 30 s.
- [ ] 6. Click into another app, like Finder, and press **⌘⇧9**. ✅ It still marks the capture.
- [ ] 7. Mute the tab (right-click the tab › Mute site), then capture. ✅ The capture is still recorded with sound (muting a tab does not silence tab capture), there is **no** silent-capture alert, and the popup's last capture shows a normal peak (not "silence").

**Only if you have an audio interface or Bluetooth headphones (optional)**
- [ ] 8. Set your output to 48 or 96 kHz and capture. ✅ The WAV plays at the right speed and length.
- [ ] 9. Switch output to Bluetooth during a capture. ✅ You get a clear error or a correct file, never a chipmunk or slowed-down file.

**Last**
- [ ] 10. Click **next sample** 5 times while the tab is armed. ✅ The capture keeps working, and the tab doesn't reload.

(The "Chrome version" check is Claude's to do, not yours.)
