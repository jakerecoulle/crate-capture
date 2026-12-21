"""Golden harness and calibration gate (F11, spec §4.6).

CI scores committed ``signals/1`` snapshots only: no audio, no model weights (``CRATE_CI=1``, ruling A13).
Extraction (``crate-golden snapshot``) runs locally and is the only part that imports the estimators.
File formats are documented in ``service/golden/README.md``.
"""
