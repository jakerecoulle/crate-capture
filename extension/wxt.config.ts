import { defineConfig } from 'wxt';

// crate-capture MV3 extension, v2 "Drop it in Live": Record/Stop a tab, the take goes to the Live device.
// `key` pins the extension id kgbhjcpfldnmldjocipmbjbfhdpebhef: the device only accepts that Origin, and
// tests pass --allowlisted-extension-id. Public key only; no private key is needed for unpacked loads.

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'crate-capture',
    description: 'Record what a tab plays and drop it into your Ableton Live set, at the playhead.',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxOV23ok582xemdVQa/C3W+BRqDOR93OwCuzHNb5nb+yF8VI/c083Z7EKkr8yiNbywRMGjt7LPAq/6+QaDSu7hZ/Rfk4xDG/8OPr5T/AbOjdKQL6eNaVa+yM+eWZJ6FZME5wzZWsEahkW+8UUbCr9itr+F7oTrDCxJWeYDwxMEcv1u0Yx3TP1xbllq9mdOYhi3YwTjAkCt8RIzW3X2+AVZo0LWoqu/CVjt8n2MULwxnPQHXSaBr5N1kdSjaY42fVfa8nPUOUPwm9YVpmDvxprvjm23tvsFMiWzh1SRJQOQ1ng0gWhasZNepoAZp1iBgoi0zFTR5W7OKsKP8Dl/XoWLQIDAQAB',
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
