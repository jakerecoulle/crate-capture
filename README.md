# crate-capture

Samplette → Ableton: capture a sample, analyze BPM/key with confidence alerts, drop it into Live as a warped track.

## Layout

| Path | What |
|---|---|
| `contracts/` | JSON Schemas (`schemas/*.v1.json`) and valid/invalid examples shared by all three parts. See `docs/contract.md` |
| `service/` | Local Python 3.12 service (uv). Vendored S-KEY in `service/vendor/skey` |
| `extension/` | Chrome MV3 extension (WXT) |
| `device/` | Max for Live device |
| `docs/` | Setup, contract, confidence, operations |

## Quick start (service, dev)

Needs [uv](https://docs.astral.sh/uv/) ≥ 0.14. uv installs Python 3.12 itself; the system `python3` is never used.

```bash
make install        # uv sync --frozen (macOS arm64 or Linux x86_64; Linux pulls CPU-only torch)
make test           # pytest, excluding slow and mac-only tests
make lint
make lock-check     # uv.lock matches pyproject.toml
```

Licences: Essentia is AGPL-3.0; the vendored S-KEY weights are non-commercial research only
(`service/vendor/skey/NOTICE.md`). Fine for this personal, local tool; do not redistribute.

Team workspace: `.team/`.
