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


@pytest.mark.parametrize(
    "state", ["analysis_failed", "delivering", "inserted", "inboxed", "dismissed", "insert_failed"]
)
def test_capture_level_required_once_analysed(state):
    capture = _load(VALID / "capture.inserted.json")
    capture.update(state=state, level=None)
    assert contracts.errors("capture", capture)


@pytest.mark.parametrize("state", ["received", "analyzing"])
def test_capture_level_may_be_null_before_analysis(state):
    capture = _load(VALID / "capture.received.json")
    capture["state"] = state
    assert contracts.errors("capture", capture) == []


def test_insert_event_level_required():
    event = _load(VALID / "event.capture-insert.json")
    for value in (None, "blue"):
        bad = copy.deepcopy(event)
        bad["payload"]["level"] = value
        assert contracts.errors("event", bad)
