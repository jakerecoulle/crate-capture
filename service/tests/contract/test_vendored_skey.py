"""Vendored S-KEY @ 80d9590: weights unchanged, importable, runs on arrays without torchaudio I/O."""

import hashlib
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

SKEY_DIR = Path(__file__).resolve().parents[2] / "vendor" / "skey"
SKEY_SHA256 = "78dfd0ad4fa9434bf7cec70a25934b7c575bda9c80e994700140770ad3a5ead4"


def test_weights_sha_matches_notice():
    digest = hashlib.sha256((SKEY_DIR / "models" / "skey.pt").read_bytes()).hexdigest()
    assert digest == SKEY_SHA256
    assert SKEY_SHA256 in (SKEY_DIR / "NOTICE.md").read_text()


def test_import_does_not_configure_root_logging():
    # subprocess: pytest installs its own root handlers
    code = "import logging, skey.key_detection; print(len(logging.getLogger().handlers))"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    assert out.stdout.strip() == "0"


@pytest.mark.slow  # loads the non-commercial weights: never in CI (wave 1 clarification)
def test_skey_gives_24_way_softmax_on_an_array():
    torch = pytest.importorskip("torch")
    from skey.key_detection import key_map, load_checkpoint, load_model_components

    ckpt = load_checkpoint(None)
    sr = ckpt["audio"]["sr"]
    hcqt, chromanet, crop = load_model_components(ckpt, torch.device("cpu"))
    t = np.arange(int(sr * 4)) / sr
    y = sum(np.sin(2 * np.pi * f * t) for f in (220.0, 261.63, 329.63)).astype(np.float32)  # A minor triad
    y /= np.abs(y).max()
    with torch.no_grad():
        probs = chromanet(crop(hcqt(torch.from_numpy(y)[None, None, :]), torch.zeros(1))).mean(0).numpy()
    assert probs.shape == (24,)
    assert abs(float(probs.sum()) - 1.0) < 1e-4
    assert len(key_map) == 24
