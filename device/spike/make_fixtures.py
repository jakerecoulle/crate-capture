"""Generate click-track WAVs with known BPM and leading silence for spike S2.

Run:  uv run --python 3.12 --with numpy --with soundfile python device/spike/make_fixtures.py

Each file: 44.1 kHz, 16-bit PCM, stereo. Beat 1 of every bar is a high (1.5 kHz)
accented click, other beats a lower (1 kHz) click, so a human can hear whether
the downbeat lands on Live's bar lines. The first downbeat sits exactly at
`lead_s` seconds (= sample index lead_s * sr). A manifest.json records the truth.
"""

import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44100
FIXTURES = [
    # name, bpm, leading silence (s) = first downbeat, bars
    ("click_120bpm_lead0.25s.wav", 120.0, 0.25, 8),
    ("click_93bpm_lead0.5s.wav", 93.0, 0.5, 8),
]


def click(freq: float, amp: float, dur: float = 0.03) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    return amp * np.sin(2 * np.pi * freq * t) * np.exp(-t * 120.0)


def render(bpm: float, lead_s: float, bars: int) -> np.ndarray:
    beat = 60.0 / bpm
    n_beats = bars * 4
    total = lead_s + n_beats * beat + 0.5  # half-second tail
    y = np.zeros(int(round(total * SR)), dtype=np.float64)
    hi, lo = click(1500.0, 0.9), click(1000.0, 0.5)
    for i in range(n_beats):
        start = int(round((lead_s + i * beat) * SR))
        c = hi if i % 4 == 0 else lo
        y[start : start + len(c)] += c[: len(y) - start]
    return np.stack([y, y], axis=1)


def main(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = []
    for name, bpm, lead, bars in FIXTURES:
        y = render(bpm, lead, bars)
        sf.write(out_dir / name, y, SR, subtype="PCM_16")
        manifest.append(
            {
                "file": name,
                "bpm": bpm,
                "first_downbeat_s": lead,
                "bars": bars,
                "sample_rate": SR,
                "duration_s": round(len(y) / SR, 6),
            }
        )
        print(f"{name}: {len(y) / SR:.3f} s, {bpm} BPM, downbeat {lead} s")
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent / "fixtures")
