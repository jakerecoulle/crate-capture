"""M1 end to end on the service side: generated click WAVs (known BPM + downbeat offset) -> capture ->
analysis (fake click models) -> ``capture.insert`` payload. Markers and the loop within 1 ms of the truth.

The payloads are also the device fixture (``device/test/lom/m1_events.json``), replayed through plan.mjs and
lom.js on FakeLive by ``device/test/lom/m1_grid_fit.test.mjs``. Regenerate with
``M1_WRITE_FIXTURE=1 uv run pytest tests/integration/pipeline/test_m1_grid_fit.py``.
"""

from __future__ import annotations

import json
import os

import pytest
from m1_helpers import CASES, DEVICE_FIXTURE, device_fixture, dump, m1_client, run_case, truth

MS = 0.001


def beat_to_s(markers: list[dict], beat: float) -> float:
    for a, b in zip(markers, markers[1:], strict=False):
        if beat <= b["beat_time"] or b is markers[-1]:
            k = (b["sample_time"] - a["sample_time"]) / (b["beat_time"] - a["beat_time"])
            return a["sample_time"] + (beat - a["beat_time"]) * k
    raise AssertionError


@pytest.fixture(scope="module")
def payloads(tmp_path_factory):
    home = tmp_path_factory.mktemp("m1")
    with m1_client(home) as c:
        out = {case.name: run_case(c, case) for case in CASES}
    if os.environ.get("M1_WRITE_FIXTURE") == "1":
        DEVICE_FIXTURE.write_text(dump(device_fixture({k: v["payload"] for k, v in out.items()})))
    return out


@pytest.mark.parametrize("case", [c for c in CASES if c.green or c.octave], ids=lambda c: c.name)
def test_green_click_is_cropped_to_whole_bars(payloads, case):
    p = payloads[case.name]["payload"]
    r = payloads[case.name]["body"]["result"]
    tr = truth(case)
    why = {d: r[d]["reasons"] for d in ("bpm", "downbeat", "system")}
    assert r["downbeat"]["level"] == "green", why
    if case.octave:
        assert r["bpm"]["reasons"] == ["OCTAVE_AMBIGUOUS"] and p["level"] == "yellow", why
        assert p["clip_name"] == f"{case.bpm:g} BPM (or {2 * case.bpm:g})"
        assert p["warp"]["region"]["octave"] == {"low": case.bpm, "high": 2 * case.bpm}
        assert p["warp"]["region"]["bars"] % 2 == 0
    else:
        assert r["bpm"]["level"] == "green" and p["level"] == "green" and p["reasons"] == [], why
        assert p["clip_name"] == f"{case.bpm:g} BPM"  # BPM only: no key part
    w = p["warp"]
    reg = w["region"]
    assert reg["looping"] is True and reg["cropped"] is True
    assert reg["beats_per_bar"] == case.beats_per_bar
    assert reg["bars"] == tr["bars"]
    assert reg["start_beat"] == 0.0 and reg["end_beat"] == tr["bars"] * case.beats_per_bar
    mk = w["markers"]
    assert len(mk) >= 2
    # start marker = beat 0 = the first downbeat (known offset), within 1 ms
    assert mk[0]["beat_time"] == 0.0
    assert abs(mk[0]["sample_time"] - tr["anchor_s"]) < MS
    # loop end on the last whole bar, within 1 ms
    assert abs(beat_to_s(mk, reg["end_beat"]) - tr["end_s"]) < MS
    assert beat_to_s(mk, reg["end_beat"]) <= tr["clip_len_s"]
    # every bar line on a true downbeat, every beat on a true click (1 ms)
    for n in range(tr["bars"] + 1):
        assert abs(beat_to_s(mk, n * case.beats_per_bar) - (tr["anchor_s"] + n * tr["bar_s"])) < MS
    clicks = [b for b in tr["beats_clip_s"] if b >= tr["anchor_s"]]
    for j, b in enumerate(clicks[: tr["bars"] * case.beats_per_bar]):
        assert abs(beat_to_s(mk, j) - b) < MS
    # the last marker is the file end (Live plays nothing after it at its own tempo)
    assert abs(mk[-1]["sample_time"] - tr["clip_len_s"]) < 0.002


@pytest.mark.parametrize(("name", "reason"), [("click_120_short", "AUDIO_SHORT")])
def test_non_green_bpm_click_is_not_cropped(payloads, name, reason):
    """R1: a non-green BPM is inserted (yellow, ?) but never cut on the doubtful grid."""
    p = payloads[name]["payload"]
    r = payloads[name]["body"]["result"]
    assert r["bpm"]["level"] == "yellow" and reason in r["bpm"]["reasons"]
    assert p["level"] == "yellow" and "?" in p["clip_name"]
    reg = p["warp"]["region"]
    assert reg["looping"] is False and reg["cropped"] is False
    mk = p["warp"]["markers"]
    assert abs(beat_to_s(mk, reg["start_beat"])) < MS  # starts at the file start: nothing cut
    assert reg["end_beat"] == mk[-1]["beat_time"]


def test_key_is_out_of_the_payload(payloads):
    for v in payloads.values():
        r, p = v["body"]["result"], v["payload"]
        assert r["key"]["enabled"] is False
        assert "·" not in p["clip_name"] and "key" not in p["clip_name"]
        # Live run: the timeline's "A – T-..." is not reliable song info -> the track is named like the clip
        assert p["track_name"] == p["clip_name"]
        shown = {c for d in ("bpm", "downbeat", "system") for c in r[d]["reasons"]}
        assert set(p["reasons"]) == shown  # key-only codes (e.g. KEY_SINGLE_WINDOW) never reach the device


def test_device_fixture_is_current(payloads):
    """The committed device fixture equals what the service emits now (regenerate: M1_WRITE_FIXTURE=1)."""
    want = json.loads(dump(device_fixture({k: v["payload"] for k, v in payloads.items()})))
    have = json.loads(DEVICE_FIXTURE.read_text())
    assert have == want
