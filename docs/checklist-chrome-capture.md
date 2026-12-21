# Chrome capture: 5-minute checklist

Just tell Claude the numbers that passed or failed, e.g. "2–5 ok, 6 failed". Claude ticks the boxes.

**Setup (1 min)**
- [x] 1. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**, and pick this folder:
      **Dev › crate-capture › CrateCapture-Chrome** (full path: `/Users/me/Dev/crate-capture/CrateCapture-Chrome`).
      Tip: in the picker, press **⌘⇧G** and paste that path. ✅ It loads with no red errors.

**On samplette.io**
- [ ] 2. Play a sample. Press **⌥⇧S** (Option-Shift-S), wait about 5 s, then press **⌥⇧S** again. ✅ The popup lists a new capture.
- [ ] 3. In the popup, click **Download WAV** and play the file. ✅ It's the part you marked, and it ends close to your second press.
- [ ] 4. While capturing, did the tab keep playing normally? ✅ No echo, no drop in volume.
- [ ] 5. Press **⌥⇧S** only once (an end mark with no start mark). ✅ You get the last 30 s.
- [ ] 6. Click into another app, like Finder, and press **⌘⇧9**. ✅ It still marks the capture.
- [ ] 7. Mute the tab (right-click the tab › Mute site), then capture. ✅ A 🔴 "silent capture" appears within 1 s.

**Only if you have an audio interface or Bluetooth headphones (optional)**
- [ ] 8. Set your output to 48 or 96 kHz and capture. ✅ The WAV plays at the right speed and length.
- [ ] 9. Switch output to Bluetooth during a capture. ✅ You get a clear error or a correct file, never a chipmunk or slowed-down file.

**Last**
- [ ] 10. Click **next sample** 5 times while the tab is armed. ✅ The capture keeps working, and the tab doesn't reload.

(The "Chrome version" check is Claude's to do, not yours.)
