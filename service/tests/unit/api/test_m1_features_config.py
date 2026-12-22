"""M1: ``[features] key`` in config.toml (default off: key is out of the MVP)."""

from __future__ import annotations

import pytest

from crate_capture.config import ConfigError, load_config


def _cfg(tmp_path, text: str | None):
    state = tmp_path / "state"
    state.mkdir()
    if text is not None:
        (state / "config.toml").write_text(text)
    return load_config({"HOME": str(tmp_path), "CRATE_CAPTURE_HOME": str(state)})


def test_key_off_by_default(tmp_path):
    assert _cfg(tmp_path, None).features_key is False


def test_key_can_be_turned_back_on(tmp_path):
    assert _cfg(tmp_path, "[features]\nkey = true\n").features_key is True


BAD = ["[features]\nkey = 1\n", "[features]\nbpm = true\n", "features = true\n", "features_key = true\n"]


@pytest.mark.parametrize("text", BAD)
def test_bad_features_refused(tmp_path, text):
    with pytest.raises(ConfigError):
        _cfg(tmp_path, text)
