"""F7 property tests (test plan H01-H05)."""

from __future__ import annotations

import numpy as np
import soundfile as sf
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from crate_capture.audio.cut import cut_clip
from crate_capture.audio.segment import SegmentParams, plan_segment

from .buffers import make_meta

SR = 1000  # 50 ms frames = 50 samples; keeps examples fast
P = SegmentParams()
GUARD = int(P.boundary_guard_s * SR)


@st.composite
def scenario(draw):
    n_s = draw(st.integers(5, 300))
    n = n_s * SR
    rng = np.random.default_rng(draw(st.integers(0, 2**32 - 1)))
    y = (0.1 * rng.standard_normal(n)).astype(np.float32)
    for _ in range(draw(st.integers(0, 4))):  # silences of random length
        s = draw(st.integers(0, n - 1))
        y[s : s + draw(st.integers(1, 5000))] = 0
    times = sorted(draw(st.lists(st.integers(0, n - 1), max_size=5)))
    ids = draw(st.lists(st.sampled_from(["A", "B", "C", None]), min_size=len(times), max_size=len(times)))
    a = draw(st.integers(0, n - 1))
    b = draw(st.integers(a + 1, n))
    bsf = draw(st.integers(0, 10**9))
    return y, times, ids, (a, b), bsf


def meta_for(y, times, ids, region, bsf):
    m = make_meta(len(y), SR, region=region, bsf=bsf)
    m["timeline"] = [
        {"frame": bsf + t, "kind": "track", "youtube_id": i} for t, i in zip(times, ids, strict=True)
    ]
    return m


@settings(max_examples=300, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(scenario())
def test_h01_segment_within_run_within_buffer(sc):
    y, times, ids, region, bsf = sc
    p = plan_segment(y, SR, meta_for(y, times, ids, region, bsf))
    n = len(y)
    a, b = p.segment
    assert 0 <= p.run[0] <= a < b <= p.run[1] <= n
    assert b - a <= int(P.max_s * SR)
    if "REGION_OUTSIDE_RUNS" not in p.notes:
        assert min(b, region[1]) > max(a, region[0])  # the segment intersects the region
        for f in p.boundaries:  # no track change (nor its guard) inside the analysed audio
            assert not (a < f + GUARD and f - GUARD < b)
    else:
        assert p.segment == p.region
    assert ("REGION_SPANS_TRACKS" in p.reasons) == any(region[0] < f < region[1] for f in p.boundaries)
    assert p.clip_len_s == (region[1] - region[0]) / SR


@settings(max_examples=100, deadline=None)
@given(scenario(), st.integers(0, 10**9))
def test_h02_buffer_start_frame_shift_invariance(sc, shift):
    y, times, ids, region, bsf = sc
    p1 = plan_segment(y, SR, meta_for(y, times, ids, region, bsf))
    p2 = plan_segment(y, SR, meta_for(y, times, ids, region, bsf + shift))
    assert repr(p1) == repr(p2)


@settings(max_examples=100, deadline=None)
@given(scenario())
def test_h04_appending_audio_after_the_run_keeps_a_bounded_segment(sc):
    y, times, ids, region, bsf = sc
    p1 = plan_segment(y, SR, meta_for(y, times, ids, region, bsf))
    if p1.run[1] == len(y) or p1.segment[1] - p1.segment[0] == int(P.max_s * SR):
        pass  # the run touches the end, or is capped: appended audio may legitimately change it
    else:
        y2 = np.concatenate([y, (0.1 * np.ones(30 * SR)).astype(np.float32)])
        p2 = plan_segment(y2, SR, meta_for(y2, times, ids, region, bsf))
        assert p2.segment == p1.segment


@settings(max_examples=40, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(
    st.sampled_from([8000, 44100, 48000]),
    st.integers(1, 2),
    st.sampled_from(["PCM_16", "PCM_24", "FLOAT"]),
    st.data(),
)
def test_h05_cut_equals_slice(tmp_path, sr, ch, subtype, data):
    n = data.draw(st.integers(1, 3000))
    a = data.draw(st.integers(0, n - 1))
    b = data.draw(st.integers(a + 1, n))
    y = np.random.default_rng(n).uniform(-1, 1, (n, ch))
    src = tmp_path / f"b{sr}{ch}{subtype}.wav"
    sf.write(str(src), y, sr, subtype=subtype)
    dt = "float32" if subtype == "FLOAT" else "int32"
    full = sf.read(str(src), dtype=dt, always_2d=True)[0]
    info = cut_clip(src, a, b, tmp_path / "clip.wav")
    assert np.array_equal(sf.read(str(info.path), dtype=dt, always_2d=True)[0], full[a:b])
