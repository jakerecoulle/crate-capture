"""Beat This! ``final0`` on arrays (spec §4.2 "Beat This").

Only a sha-verified local checkpoint is ever loaded. ``beat_this`` treats a missing path as a
checkpoint *name* and downloads it through ``torch.hub``; we check the file first so analysis
never touches the network (charter: no network at analysis time).
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from crate_capture.estimators.fetch import ModelError, verify_file

SR = 22050


class BeatThis:
    def __init__(self, checkpoint: Path, sha256: str, device: str = "cpu"):
        checkpoint = Path(checkpoint)
        if not checkpoint.is_file():
            raise ModelError(f"Beat This checkpoint missing: {checkpoint} (run crate-capture fetch-models)")
        verify_file(checkpoint, sha256)
        from beat_this.inference import Audio2Beats

        self._a2b = Audio2Beats(checkpoint_path=str(checkpoint), device=device, dbn=False)

    def __call__(self, y22k: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Mono float32 at 22050 Hz -> (beats, downbeats) in seconds from the array start."""
        beats, downbeats = self._a2b(np.asarray(y22k, dtype=np.float32), SR)
        return np.asarray(beats, dtype=np.float64), np.asarray(downbeats, dtype=np.float64)
