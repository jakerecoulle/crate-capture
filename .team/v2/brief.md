# v2 brief — "Drop it in Live" (2026-12-29)

## Goal (the user's words, condensed)
An extremely simple product that LOOKS COOL and tells people, simply, what's happening.

1. **Deliverable 1 (one shot, no milestones):** capture audio from a Chrome tab (samplette.io, etc.).
   - It lands as a NEW AUDIO TRACK in the open Ableton Live set, in ARRANGEMENT view, AT THE PLAYHEAD, UNWARPED.
   - Trimming head/tail silence is OK (an earlier user ask).
   - No BPM, key, grid, warp, crop or loop.
   - Name: something simple (the source title or the time).
2. **Iteration 2 (design for it now, don't build it):** the same behaviour from the PHONE. The user records a voice memo (or shares any audio) and it shows up in the open Ableton project.
   - The architecture for #1 must make #2 a small addition.
   - This probably means a cloud relay of some kind. Evaluate the options: an own tiny cloud service, a Dropbox/iCloud folder the Mac watches, a Shortcuts upload, etc.
   - Cost, accounts and privacy matter. The leader escalates anything that costs money or needs a new account to the user, so give a recommendation and a price.

## Requirements
- **R1 Simple.** One obvious action to capture.
  - Clear, friendly status: "Recording…", "Sending to Live…", "On track 7 at bar 33".
  - Never a silent failure. If Live isn't open, the device isn't loaded or the upload failed, say so plainly and give the fix.
- **R2 Looks cool.** The Chrome popup or side panel is a showcase.
- **R3 Safe insert.** Unwarped audio in Arrangement view, at the playhead, on a new audio track.
  - Never touch the user's existing tracks or clips.
  - Never save, open or delete projects.
- **R4 Phone-ready.** The architecture supports iteration 2 with minimal extra pieces.
- **R5 Reuse what works:**
  - The existing Chrome MV3 extension (WXT, `extension/`) already captures tab audio reliably.
  - The Max for Live device (`device/`): lom.js runs the Live API ops; node_main.mjs talks to a local service.
  - The local FastAPI service (`service/`, 127.0.0.1:47823) stores captures.
  - Much of the analysis code (BPM, key, grid) becomes unnecessary. Say what to delete or park.
- **R6 Platform.** Live 12 Suite on macOS arm64. For arrangement clips the Live API (Live 12) has `Track.create_audio_clip(file_path, position)`; verify it in the docs.

## Non-goals
BPM, key, warp, grid, song identification, review inboxes, anything rekordbox.

## Constraints (security; keep them)
- No writes to Ableton's user folders (Music/Ableton, Library/Preferences/Ableton). A hook blocks shell commands that even name them.
- Never touch the user's real Chrome profile in tests.
- No audible sound in tests (`--mute-audio`).
- Tests use ports 47893–47911, never 47823.
- Ask before anything involving money, accounts or publishing.
- GitHub Actions budget is $10/month: keep CI minimal.
