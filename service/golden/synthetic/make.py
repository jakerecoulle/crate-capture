"""Deterministic synthetic fixtures for the estimators and the golden gate G5 (F4).

Each fixture is ``<name>.wav`` (44.1 kHz PCM s24, like a capture) plus ``<name>.json`` with the
exact ground truth: ``true_bpm``, ``true_key``, ``beats``, ``downbeats`` (seconds from file start).
Generated on demand (``*.wav`` is git-ignored); no randomness except seeded noise.

    uv run python golden/synthetic/make.py OUT_DIR [--only NAME ...]
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44100
SEED = 20261220

TONIC_PC = {
    "C": 0,
    "Db": 1,
    "D": 2,
    "Eb": 3,
    "E": 4,
    "F": 5,
    "F#": 6,
    "G": 7,
    "Ab": 8,
    "A": 9,
    "Bb": 10,
    "B": 11,
}
MAJOR_PROG = [(0, "maj"), (5, "maj"), (7, "maj"), (0, "maj")]  # I IV V I
MINOR_PROG = [(0, "min"), (5, "min"), (7, "maj"), (0, "min")]  # i iv V i (harmonic minor)
TRIAD = {"maj": (0, 4, 7), "min": (0, 3, 7)}


@dataclass
class Truth:
    name: str
    duration_s: float
    sr: int = SR
    true_bpm: float | None = None
    true_key: str | None = None
    meter: int | None = None
    beats: list[float] = field(default_factory=list)
    downbeats: list[float] = field(default_factory=list)
    note: str = ""


def midi_hz(m: float) -> float:
    return 440.0 * 2.0 ** ((m - 69) / 12)


def beat_grid(bpm: float, duration_s: float, offset_s: float = 0.0) -> np.ndarray:
    period = 60.0 / bpm
    n = int(np.floor((duration_s - offset_s - 0.05) / period)) + 1
    return offset_s + period * np.arange(n)


def quantized_grid(bpm: float, n: int, fps: float = 50.0, offset_s: float = 0.0) -> np.ndarray:
    """Beat times rounded to a ``fps`` frame grid, as a 50 fps beat tracker reports them (T4)."""
    t = offset_s + (60.0 / bpm) * np.arange(n)
    return np.round(t * fps) / fps


def _burst(freq: float, dur_s: float, decay_s: float, amp: float) -> np.ndarray:
    t = np.arange(int(dur_s * SR)) / SR
    return (amp * np.sin(2 * np.pi * freq * t) * np.exp(-t / decay_s)).astype(np.float64)


def _kick(amp: float = 0.8) -> np.ndarray:
    t = np.arange(int(0.25 * SR)) / SR
    f = 50 + 70 * np.exp(-t / 0.03)
    phase = 2 * np.pi * np.cumsum(f) / SR
    return amp * np.sin(phase) * np.exp(-t / 0.08)


def _tone(freq: float, n: int, amp: float) -> np.ndarray:
    t = np.arange(n) / SR
    y = sum((amp / h) * np.sin(2 * np.pi * freq * h * t) for h in (1, 2, 3, 4))
    env = np.minimum(1.0, np.minimum(t / 0.02, (n / SR - t) / 0.05))
    return y * np.clip(env, 0, 1)


def _place(buf: np.ndarray, t_s: float, sig: np.ndarray) -> None:
    a = int(round(t_s * SR))
    if a >= len(buf) or a < 0:
        return
    b = min(len(buf), a + len(sig))
    buf[a:b] += sig[: b - a]


def render(
    bpm: float | None,
    duration_s: float,
    key: str | None = None,
    meter: int = 4,
    offset_s: float = 0.0,
    clicks: bool = True,
    kick_every: int = 1,
    accent: bool = True,
    pad: bool = True,
    static_harmony: bool = False,
    beats: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Mix clicks, kick and a chord pad on a beat grid. Returns (audio, beats, downbeats)."""
    n = int(round(duration_s * SR))
    y = np.zeros(n)
    if beats is None:
        beats = beat_grid(bpm, duration_s, offset_s) if bpm else np.zeros(0)
    downs = beats[::meter]
    for i, t in enumerate(beats):
        is_down = i % meter == 0
        if clicks:
            if is_down and accent:
                _place(y, t, _burst(1800.0, 0.04, 0.008, 0.6))
            else:
                _place(y, t, _burst(1200.0, 0.03, 0.006, 0.35))
        if kick_every and i % kick_every == 0:
            _place(y, t, _kick(0.8 if is_down else 0.6))
    if key and pad:
        tonic, mode = key.split()
        root = 48 + TONIC_PC[tonic]
        prog = MAJOR_PROG if mode == "major" else MINOR_PROG
        if static_harmony or len(downs) == 0:
            spans = [(0.0, duration_s, prog[0])]
        else:
            edges = list(downs) + [duration_s]
            spans = [(edges[k], edges[k + 1], prog[k % len(prog)]) for k in range(len(downs))]
            if downs[0] > 0:
                spans.insert(0, (0.0, downs[0], prog[-1]))
        for a, b, (deg, q) in spans:
            m = int(round((b - a) * SR))
            chord = sum(_tone(midi_hz(root + deg + iv), m, 0.08) for iv in TRIAD[q])
            bass = _tone(midi_hz(root + deg - 12), m, 0.12)
            _place(y, a, chord + bass)
    return y, beats, downs


def pink_noise(n: int, rng: np.random.Generator) -> np.ndarray:
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.arange(len(spec))
    f[0] = 1
    y = np.fft.irfft(spec / np.sqrt(f), n)
    return 0.3 * y / np.max(np.abs(y))


def _write(out: Path, truth: Truth, y: np.ndarray) -> None:
    pk = np.max(np.abs(y)) if len(y) else 0.0
    if pk > 0.95:
        y = y * (0.95 / pk)
    sf.write(out / f"{truth.name}.wav", y.astype(np.float32), SR, subtype="PCM_24")
    (out / f"{truth.name}.json").write_text(json.dumps(asdict(truth), indent=1) + "\n")


def _song(name: str, bpm: float, key: str, dur: float = 60.0, **kw) -> Callable[[], tuple[Truth, np.ndarray]]:
    def build():
        y, b, d = render(bpm, dur, key, **kw)
        meter = kw.get("meter", 4)
        return Truth(
            name, dur, true_bpm=bpm, true_key=key, meter=meter, beats=b.tolist(), downbeats=d.tolist()
        ), y

    return build


def _splice() -> tuple[Truth, np.ndarray]:
    b1 = 0.25 + (60 / 120) * np.arange(20)
    b2 = b1[-1] + 60 / 120 + (60 / 135) * np.arange(20)
    beats = np.concatenate([b1, b2])
    y, _, d = render(None, float(beats[-1] + 1.0), "C major", beats=beats)
    return Truth(
        "splice_120_135",
        float(beats[-1] + 1.0),
        true_bpm=None,
        true_key="C major",
        meter=4,
        beats=beats.tolist(),
        downbeats=d.tolist(),
        note="tempo splice 120 -> 135 after 20 beats",
    ), y


def _phase_jump() -> tuple[Truth, np.ndarray]:
    b1 = 0.2 + 0.5 * np.arange(40)
    b2 = b1[-1] + 0.75 + 0.5 * np.arange(40)  # grid shifted by half a beat: one 1.5x IBI
    beats = np.concatenate([b1, b2])
    dur = float(beats[-1] + 1.0)
    y, _, d = render(None, dur, "C major", beats=beats)
    return Truth(
        "phasejump_120_Cmaj",
        dur,
        true_bpm=120.0,
        true_key="C major",
        meter=4,
        beats=beats.tolist(),
        downbeats=d.tolist(),
        note="120 BPM; grid shifts by half a beat after beat 40",
    ), y


def _silence() -> tuple[Truth, np.ndarray]:
    return Truth("silence_60", 60.0, note="digital silence"), np.zeros(60 * SR)


def _noise() -> tuple[Truth, np.ndarray]:
    return Truth("pink_noise_60", 60.0, note="seeded pink noise"), pink_noise(
        60 * SR, np.random.default_rng(SEED)
    )


def _buffer_180() -> tuple[Truth, np.ndarray]:
    y, b, d = render(126.0, 180.0, "G minor")
    return Truth(
        "buffer_180_126_Gmin",
        180.0,
        true_bpm=126.0,
        true_key="G minor",
        meter=4,
        beats=b.tolist(),
        downbeats=d.tolist(),
        note="RSS bench (T13)",
    ), y


FIXTURES: dict[str, Callable[[], tuple[Truth, np.ndarray]]] = {
    "click_70_Amin": _song("click_70_Amin", 70.0, "A minor"),
    "click_85_Dmin": _song("click_85_Dmin", 85.0, "D minor", offset_s=0.37),
    "click_92_Fmaj": _song("click_92_Fmaj", 92.0, "F major"),
    "click_128_Cmaj": _song("click_128_Cmaj", 128.0, "C major", offset_s=0.11),
    "click_140_Emin": _song("click_140_Emin", 140.0, "E minor"),
    "click_171.43_Bbmaj": _song("click_171.43_Bbmaj", 171.43, "Bb major"),
    "click_174_Cmaj": _song("click_174_Cmaj", 174.0, "C major"),
    "halftime_170_Amin": _song("halftime_170_Amin", 170.0, "A minor", kick_every=2),
    "meter34_120_Dmaj": _song("meter34_120_Dmaj", 120.0, "D major", meter=3),
    "meter44_120_Dmaj": _song("meter44_120_Dmaj", 120.0, "D major", meter=4),
    "static_120_Amin": _song("static_120_Amin", 120.0, "A minor", accent=False, static_harmony=True),
    "triads_100_Cmaj": _song("triads_100_Cmaj", 100.0, "C major", clicks=False),
    "triads_100_Amin": _song("triads_100_Amin", 100.0, "A minor", clicks=False),
    "triads_100_F#maj": _song("triads_100_F#maj", 100.0, "F# major", clicks=False),
    "triads_100_Ebmin": _song("triads_100_Ebmin", 100.0, "Eb minor", clicks=False),
    "short_5_120_Cmaj": _song("short_5_120_Cmaj", 120.0, "C major", dur=5.0),
    "short_25_120_Cmaj": _song("short_25_120_Cmaj", 120.0, "C major", dur=25.0),
    "steady_90_110_Gmaj": _song("steady_90_110_Gmaj", 110.0, "G major", dur=90.0),
    "splice_120_135": _splice,
    "phasejump_120_Cmaj": _phase_jump,
    "silence_60": _silence,
    "pink_noise_60": _noise,
    "buffer_180_126_Gmin": _buffer_180,
}


def make(out: Path, only: list[str] | None = None) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    written = []
    for name, build in FIXTURES.items():
        if only and name not in only:
            continue
        truth, y = build()
        _write(out, truth, y)
        written.append(out / f"{name}.wav")
    return written


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("out", type=Path)
    ap.add_argument("--only", nargs="*")
    args = ap.parse_args(argv)
    for p in make(args.out, args.only):
        print(p)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
