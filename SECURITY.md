# Security

Found a security problem? Please report it privately: open the repo's **Security** tab and click
**Report a vulnerability**. Please don't open a public issue for it.

## What the design protects

- **Phone audio** is encrypted on the phone (AES-256-GCM). Only the paired Mac can decrypt it; the relay stores
  only encrypted chunks and deletes them once delivered, or after 7 days.
- **Tokens** are random and per device. The relay stores only their SHA-256 hashes.
- **The relay** has per-network signup limits, per-Mac daily caps, a storage cap, and an off switch
  (`RELAY_MODE`). It holds no secrets.
- **Chrome captures** never leave the Mac. The device accepts requests only from `127.0.0.1` and checks the
  extension's Origin.

The details are in [`contracts/relay-v1.md`](contracts/relay-v1.md) and [`contracts/drop-v2.md`](contracts/drop-v2.md).
