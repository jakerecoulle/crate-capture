import { defineConfig } from 'wxt';

// crate-capture MV3 extension (F3 capture core; F9 adds the badge/review UI, F10 the Samplette scraper).
// `key` pins the extension id kgbhjcpfldnmldjocipmbjbfhdpebhef: the service only accepts that Origin, and
// tests pass --allowlisted-extension-id. Public key only; no private key is needed for unpacked loads.
// S3_NO_HOST=1 builds a variant without host permissions (local-network-access probe, scripts/lna-probe.mjs).
const noHost = process.env.S3_NO_HOST === '1';

export default defineConfig({
  outDir: noHost ? '.output-nohost' : '.output',
  manifest: {
    name: 'crate-capture',
    description: 'Capture the playing sample (lossless) and send it to the local crate-capture service.',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxOV23ok582xemdVQa/C3W+BRqDOR93OwCuzHNb5nb+yF8VI/c083Z7EKkr8yiNbywRMGjt7LPAq/6+QaDSu7hZ/Rfk4xDG/8OPr5T/AbOjdKQL6eNaVa+yM+eWZJ6FZME5wzZWsEahkW+8UUbCr9itr+F7oTrDCxJWeYDwxMEcv1u0Yx3TP1xbllq9mdOYhi3YwTjAkCt8RIzW3X2+AVZo0LWoqu/CVjt8n2MULwxnPQHXSaBr5N1kdSjaY42fVfa8nPUOUPwm9YVpmDvxprvjm23tvsFMiWzh1SRJQOQ1ng0gWhasZNepoAZp1iBgoi0zFTR5W7OKsKP8Dl/XoWLQIDAQAB',
    // unlimitedStorage: the outbox holds up to ~50 MB per capture and must never be evicted (R9).
    // tabs (F3b review B1): the popup and alerts name the armed tab (title + host).
    permissions: ['tabs', 'tabCapture', 'offscreen', 'downloads', 'storage', 'unlimitedStorage', 'alarms', 'notifications'],
    // Required (S3): without it the POST to the local service fails as CORS.
    host_permissions: noHost ? [] : ['http://127.0.0.1/*'],
    icons: { 128: '/icon-128.png' },
    action: { default_title: 'crate-capture: Arm this tab (⌃⇧S marks in / out)' },
    commands: {
      // Named (non-global) command: pressing it grants tab capture for the active tab, so the
      // hotkey alone arms an unarmed tab (user probe, 2026-12-20). Mac shows ⌃⇧S.
      mark: {
        // F3b: Chrome on Mac refused Option (⌥) shortcuts for the user; MacCtrl is the Control key (⌃).
        suggested_key: { default: 'Ctrl+Shift+S', mac: 'MacCtrl+Shift+S' },
        description: 'Mark in / out (arms the tab on first press)',
      },
      // Global commands work when Chrome is not focused but cannot grant tab capture:
      // they only mark on an already armed tab. Chrome limits globals to Ctrl+Shift+[0-9] (⌘⇧9 on Mac).
      'global-mark': {
        suggested_key: { default: 'Ctrl+Shift+9', mac: 'Command+Shift+9' },
        description: 'Mark in / out on the armed tab (works from any app)',
        global: true,
      },
      'last-30': {
        description: 'Save the last 30 seconds of the armed tab',
      },
    },
  },
});
