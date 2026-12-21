# S-KEY (vendored)

- Source: https://github.com/deezer/skey at commit `80d9590e150b836a341dfc6dbf05aa20bc81d10b`.
- Files: `__init__.py`, `chromanet.py`, `convnext.py`, `hcqt.py`, `key_detection.py`, `models/skey.pt`.
- Code: MIT, Copyright (c) 2019-present Deezer SA (see `LICENSE`).
- **Weights (`models/skey.pt`) are NOT MIT.** Upstream README: the weights may be used only for
  non-commercial research purposes. crate-capture is a personal, local, $0 tool; do not
  redistribute or use commercially.
- `models/skey.pt` sha256: `78dfd0ad4fa9434bf7cec70a25934b7c575bda9c80e994700140770ad3a5ead4` (748 KB).
- Runtime deps: torch, torchaudio (transforms only; never `torchaudio.load`), nnAudio 0.3.3
  (`hcqt.VQT` subclasses `nnAudio.features.vqt.VQT`), einops 0.8, tqdm.
- Local changes: see `PATCHES.md`.
