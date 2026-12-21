"""Vendored S-KEY (Deezer, @80d9590) on arrays, one 20 s window at a time (spec §4.2 "S-KEY", T13).

Weights are non-commercial research only: CI never loads them (wave 1 clarification).
nnAudio ``print``s while it builds its kernels, so loading redirects Python's stdout to stderr;
never use the child's stdout for IPC.
"""

from __future__ import annotations

import contextlib
import sys
from pathlib import Path

import numpy as np

SR = 22050
SKEY_COMMIT = "80d9590"


class SKey:
    def __init__(self, checkpoint: Path | None = None, device: str = "cpu"):
        import torch

        with contextlib.redirect_stdout(sys.stderr):
            from skey.key_detection import key_map, load_checkpoint, load_model_components

            ckpt = load_checkpoint(checkpoint)
            if int(ckpt["audio"]["sr"]) != SR:
                raise ValueError(f"S-KEY checkpoint expects {ckpt['audio']['sr']} Hz, not {SR}")
            self._device = torch.device(device)
            self._hcqt, self._chromanet, self._crop = load_model_components(ckpt, self._device)
        self.class_names: list[str] = [key_map[i] for i in range(len(key_map))]

    def probs(self, window22k: np.ndarray) -> np.ndarray:
        """One peak-normalised mono window at 22050 Hz -> (24,) softmax in ``class_names`` order."""
        import torch

        x = torch.from_numpy(np.ascontiguousarray(window22k, dtype=np.float32))[None, None, :]
        with torch.inference_mode(), contextlib.redirect_stdout(sys.stderr):
            out = self._chromanet(self._crop(self._hcqt(x.to(self._device)), torch.zeros(1)))
        return out.mean(0).detach().cpu().numpy().astype(np.float64)
