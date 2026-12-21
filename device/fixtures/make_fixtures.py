"""Generate the F2 self-test fixtures: click WAVs + manifest.json with full op lists.

Run:  python3 device/fixtures/make_fixtures.py [OUT_DIR]     (stdlib only, Python >= 3.9)

Each WAV: 44.1 kHz, 16-bit PCM, stereo. Beat 1 of every bar is a high (1.5 kHz)
accented click, the other beats a lower (1 kHz) click, so a human hears whether
the downbeat lands on Live's bar lines. The first downbeat starts exactly at
sample round(lead_s * SR). The file ends 0.5 s after the last beat.

manifest.json holds, per fixture, the exact op list the device runs (the same
shape F8 `plan.mjs` must produce for a capture.insert event). Clip paths are
written as "$FIXTURES/<file>"; the device substitutes its fixtures folder.
Markers follow spec section 4.5 (clip_mode=region, octave factor m=1).
"""

import json
import math
import struct
import sys
import wave
from pathlib import Path

SR = 44100
BEATS_PER_BAR = 4
TAIL_S = 0.5

COLORS = {"green": 0x3DC300, "yellow": 0xFFE600, "red": 0xFF3636}

# file, bpm, lead (s) = first downbeat, bars, level, marker mode, track name, clip name
FIXTURES = [
    ("click_120bpm_lead0.25s.wav", 120.0, 0.25, 8, "green", "two",
     "Selftest \u2013 120 click", "120 BPM \u00b7 C maj"),
    ("click_93bpm_lead0.5s.wav", 93.0, 0.5, 8, "yellow", "two",
     "Selftest \u2013 93 click", "93 BPM? (186) \u00b7 D min / F maj?"),
    ("click_100bpm_lead0s.wav", 100.0, 0.0, 8, "red", "per_beat",
     "Selftest \u2013 100 click", "100 BPM? \u00b7 ?? key !"),
]


def click(freq, amp, dur=0.03):
    n = int(dur * SR)
    return [amp * math.sin(2 * math.pi * freq * i / SR) * math.exp(-(i / SR) * 120.0) for i in range(n)]


def render(bpm, lead_s, bars):
    """Return (pcm bytes, n_frames, onset frames of every beat)."""
    beat = 60.0 / bpm
    n_beats = bars * BEATS_PER_BAR
    n = int(round((lead_s + n_beats * beat + TAIL_S) * SR))
    y = [0.0] * n
    hi, lo = click(1500.0, 0.9), click(1000.0, 0.5)
    onsets = []
    for i in range(n_beats):
        start = int(round((lead_s + i * beat) * SR))
        onsets.append(start)
        c = hi if i % BEATS_PER_BAR == 0 else lo
        for j, v in enumerate(c):
            if start + j < n:
                y[start + j] += v
    frames = bytearray()
    for v in y:
        s = max(-32768, min(32767, int(round(v * 32767))))
        frames += struct.pack("<hh", s, s)
    return bytes(frames), n, onsets


def markers_for(bpm, lead_s, clip_len_s, mode):
    """(0, anchor) ... and a FINAL marker at the end of the file, extrapolated at the measured
    tempo: beat (clip_len - anchor)/P at sample clip_len.

    Live always shows a tail pseudo-marker 1/32 beat after the last marker, spaced at its OWN
    guessed tempo (Live 12.4.16 SELFTEST, 2026-12-20). With the last marker at the file end,
    no audible audio plays at that guessed tempo. per_beat = DRIFT_SEVERE path.
    """
    p = 60.0 / bpm
    end = [round((clip_len_s - lead_s) / p, 9), round(clip_len_s, 9)]
    if mode == "per_beat":
        n_beats = int(math.floor((clip_len_s - lead_s - TAIL_S) / p + 1e-9))
        return [[float(j), round(lead_s + j * p, 9)] for j in range(n_beats)] + [end]
    return [[0.0, lead_s], end]


def ops_for(path, track_name, clip_name, rgb, level, markers):
    ops = [
        ["find_clip_by_path", path],
        ["create_audio_track"],
        ["set_track_name", "$track", track_name],
        ["create_audio_clip", "$track", 0, path],
        ["set_warping", "$clip", 1],
        ["remove_existing_warp_markers", "$clip"],
    ]
    ops += [["add_warp_marker", "$clip", b, s] for b, s in markers]
    ops += [
        ["set_clip_color", "$clip", rgb],
        ["set_clip_name", "$clip", clip_name],
        ["readback", {"level": level}],
    ]
    return ops


def build(out_dir):
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures = []
    for name, bpm, lead, bars, level, mode, tname, cname in FIXTURES:
        pcm, n, onsets = render(bpm, lead, bars)
        with wave.open(str(out_dir / name), "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(pcm)
        dur = n / SR
        markers = markers_for(bpm, lead, dur, mode)
        path = "$FIXTURES/" + name
        fixtures.append({
            "file": name, "bpm": bpm, "first_downbeat_s": lead, "bars": bars,
            "sample_rate": SR, "frames": n, "duration_s": round(dur, 6),
            "first_onset_frame": onsets[0], "level": level, "marker_mode": mode,
            "track_name": tname, "clip_name": cname, "color_rgb": COLORS[level],
            "markers": markers,
            "request": {"id": "selftest-" + name, "mode": "insert",
                        "ops": ops_for(path, tname, cname, COLORS[level], level, markers)},
        })
        print("%s: %.3f s, %s BPM, downbeat %s s, %d markers, %s" % (name, dur, bpm, lead, len(markers), level))
    manifest = {"schema": "lom-selftest/1", "fixtures": fixtures}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    build(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent)
