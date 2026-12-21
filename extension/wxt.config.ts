import { defineConfig } from 'wxt';

// Spike S3: minimal MV3 tab-capture extension.
// `key` pins the extension id (kgbhjcpfldnmldjocipmbjbfhdpebhef) so tests can pass
// --allowlisted-extension-id. Public key only; no private key is needed for unpacked loads.
// S3_NO_HOST=1 builds a variant without host permissions (local-network-access probe).
const noHost = process.env.S3_NO_HOST === '1';

export default defineConfig({
  outDir: noHost ? '.output-nohost' : '.output',
  manifest: {
    name: 'crate-capture (S3 spike)',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxOV23ok582xemdVQa/C3W+BRqDOR93OwCuzHNb5nb+yF8VI/c083Z7EKkr8yiNbywRMGjt7LPAq/6+QaDSu7hZ/Rfk4xDG/8OPr5T/AbOjdKQL6eNaVa+yM+eWZJ6FZME5wzZWsEahkW+8UUbCr9itr+F7oTrDCxJWeYDwxMEcv1u0Yx3TP1xbllq9mdOYhi3YwTjAkCt8RIzW3X2+AVZo0LWoqu/CVjt8n2MULwxnPQHXSaBr5N1kdSjaY42fVfa8nPUOUPwm9YVpmDvxprvjm23tvsFMiWzh1SRJQOQ1ng0gWhasZNepoAZp1iBgoi0zFTR5W7OKsKP8Dl/XoWLQIDAQAB',
    permissions: ['tabCapture', 'offscreen', 'downloads', 'storage'],
    host_permissions: noHost ? [] : ['http://127.0.0.1/*', 'http://localhost/*'],
    action: { default_title: 'Arm crate-capture on this tab' },
    commands: {
      mark: {
        suggested_key: { default: 'Alt+Shift+S', mac: 'Alt+Shift+S' },
        description: 'Mark in / out',
      },
    },
  },
});
