# Local patches to vendored S-KEY

| Id | File | Change | Why |
|---|---|---|---|
| P1 | `key_detection.py` | Removed import-time `logging.basicConfig(level=logging.INFO)` | It configured the root logger on import and would override the service's JSON logging |
| P2 | `key_detection.py` | `load_checkpoint` raises `RuntimeError` when `CRATE_CI=1` | CI never loads the non-commercial weights, even from an unmarked test (F1 review m4) |

Everything else is byte-identical to upstream `80d9590`. Do not call `load_audio` /
`detect_key` from the service: they use `torchaudio.load`, which needs torchcodec on
torchaudio >= 2.9. Decode with `crate_capture.audio.io` and call `load_model_components` on arrays.
`cli.py` was not vendored, so `skey.cli` does not exist.
