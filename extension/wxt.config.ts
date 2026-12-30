import { defineConfig } from 'wxt';

// crate-capture MV3 extension, v2 "Drop it in Live": Record/Stop a tab, the take goes to the Live device.
// No manifest key (leader ruling, 2026-12-29): the device accepts any chrome-extension:// origin, so each
// unpacked install keeps its own id. Tests compute that id from the build path (tests/e2e/ext-id.ts).

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'crate-capture',
    description: 'Record what a tab plays and drop it into your Ableton Live set, at the playhead.',
    // unlimitedStorage: the outbox holds up to ~100 MB per 5-min take and must never be evicted.
    // tabs: the take is named after the tab title.
    permissions: ['tabs', 'tabCapture', 'offscreen', 'downloads', 'storage', 'unlimitedStorage'],
    // Required (S3): without it the POST to the local device fails as CORS.
    host_permissions: ['http://127.0.0.1/*'],
    icons: { 128: '/icon-128.png' },
    action: { default_title: 'Crate Capture: record this tab into Live (⌃⇧S)' },
    commands: {
      // Named (non-global) command: pressing it grants tab capture for the active tab, so the
      // hotkey alone arms an unarmed tab (user probe, 2026-12-20). Mac shows ⌃⇧S.
      mark: {
        // F3b: Chrome on Mac refused Option (⌥) shortcuts for the user; MacCtrl is the Control key (⌃).
        suggested_key: { default: 'Ctrl+Shift+S', mac: 'MacCtrl+Shift+S' },
        description: 'Record / Stop this tab (sends the take to Live)',
      },
      // Global commands work when Chrome is not focused but cannot grant tab capture:
      // they only mark on an already armed tab. Chrome limits globals to Ctrl+Shift+[0-9] (⌘⇧9 on Mac).
      'global-mark': {
        suggested_key: { default: 'Ctrl+Shift+9', mac: 'Command+Shift+9' },
        description: 'Record / Stop the last recorded tab (works from any app)',
        global: true,
      },
    },
  },
});
