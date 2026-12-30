# Third-party code in the phone PWA

| Package | Version | Licence | Used for | Licence text |
|---|---|---|---|---|
| [jsQR](https://github.com/cozmo/jsQR) | 1.4.0 (pinned, npm lockfile integrity) | Apache-2.0 | In-app QR scanner when the browser has no `BarcodeDetector` (iOS). Bundled into `dist/assets` by Vite and loaded only when the scanner opens; never from a CDN. | `public/licenses/jsqr-LICENSE.txt` (shipped as `/licenses/jsqr-LICENSE.txt`) |

Test-only (not shipped): `qrcode` (MIT) draws the QR the fake camera shows in e2e.
