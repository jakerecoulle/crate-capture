"""R1 / gate G6: no result path may carry a value without a level."""

import copy
import json
from pathlib import Path

import pytest

from crate_capture import contracts

VALID = Path(__file__).resolve().parents[3] / "contracts" / "examples" / "valid"
RESULTS = sorted(VALID.glob("result.*.json"))
DIMENSIONS = ["bpm", "key", "downbeat", "system"]


def _load(path: Path):
    return json.loads(path.read_text())


@pytest.mark.parametrize("path", RESULTS, ids=lambda p: p.stem)
@pytest.mark.parametrize("mutation", ["missing", "null", "unknown"])
def test_result_top_level_level_is_required(path, mutation):
    result = _load(path)
    if mutation == "missing":
        del result["level"]
    else:
        result["level"] = None if mutation == "null" else "orange"
    assert contracts.errors("result", result)


@pytest.mark.parametrize("path", RESULTS, ids=lambda p: p.stem)
@pytest.mark.parametrize("dim", DIMENSIONS)
@pytest.mark.parametrize("mutation", ["missing", "null"])
def test_each_dimension_level_is_required(path, dim, mutation):
    result = _load(path)
    if mutation == "missing":
        del result[dim]["level"]
    else:
        result[dim]["level"] = None
    assert contracts.errors("result", result)


@pytest.mark.parametrize("dim", DIMENSIONS)
def test_dimension_itself_is_required(dim):
    result = _load(RESULTS[0])
    del result[dim]
    assert contracts.errors("result", result)


def test_result_nested_in_capture_is_checked():
    capture = _load(VALID / "capture.inserted.json")
    capture["result"]["bpm"]["level"] = None
    assert contracts.errors("capture", capture)


AFTER_ANALYSIS = ["analysis_failed", "delivering", "inserted", "inboxed", "dismissed", "insert_failed"]


@pytest.mark.parametrize("state", AFTER_ANALYSIS)
def test_capture_level_and_result_required_once_analysed(state):
    capture = _load(VALID / "capture.inserted.json")
    capture["state"] = state
    assert contracts.errors("capture", capture) == []
    for drop in (["level"], ["result"], ["level", "result"]):
        bad = copy.deepcopy(capture)
        for k in drop:
            del bad[k]
        assert contracts.errors("capture", bad), (state, drop)
    capture["level"] = None
    assert contracts.errors("capture", capture)


@pytest.mark.parametrize("state", ["received", "analyzing"])
def test_capture_level_absent_before_analysis(state):
    capture = _load(VALID / "capture.received.json")
    capture["state"] = state
    assert "level" not in capture
    assert contracts.errors("capture", capture) == []
    for value in ("green", None):
        capture["level"] = value
        assert contracts.errors("capture", capture)


@pytest.mark.parametrize("path", RESULTS, ids=lambda p: p.stem)
@pytest.mark.parametrize("dim", DIMENSIONS)
def test_nongreen_dimension_needs_a_reason(path, dim):
    result = _load(path)
    result[dim].update(level="yellow", reasons=[])
    assert contracts.errors("result", result)


@pytest.mark.parametrize("dim", DIMENSIONS)
def test_clip_level_consistent_with_dimensions(dim):
    result = _load(VALID / "result.t3-yellow-octave.json")
    for d in DIMENSIONS:
        result[d].update(level="green", reasons=[])
    result.update(level="green")
    assert contracts.errors("result", result) == []
    result[dim].update(level="yellow", reasons=["X1"])
    assert contracts.errors("result", result), "green clip hides a yellow dimension"
    result[dim]["level"] = "red"
    result["level"] = "yellow"
    assert contracts.errors("result", result), "red dimension under a yellow clip"
    result["level"] = "red"
    assert contracts.errors("result", result) == []


def test_insert_event_level_required():
    event = _load(VALID / "event.capture-insert.json")
    for value in (None, "blue"):
        bad = copy.deepcopy(event)
        bad["payload"]["level"] = value
        assert contracts.errors("event", bad)


def test_insert_event_nongreen_needs_reasons():
    event = _load(VALID / "event.capture-insert.json")
    event["payload"]["reasons"] = []
    assert contracts.errors("event", event)
    event["payload"]["level"] = "green"
    assert contracts.errors("event", event) == []


SPEC_RGB = {"green": 0x3DC300, "yellow": 0xFFE600, "red": 0xFF3636}


@pytest.mark.parametrize("path", RESULTS, ids=lambda p: p.stem)
def test_display_color_matches_level(path):
    """docs/contract.md: the colour the device writes is the spec colour of the result's level."""
    result = _load(path)
    assert result["display"]["color_rgb"] == SPEC_RGB[result["level"]]
