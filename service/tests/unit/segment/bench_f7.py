"""F7 bench (not collected by pytest). Run: ``uv run python tests/unit/segment/bench_f7.py [workdir]``."""

from __future__ import annotations

import copy
import hashlib
import json
import resource
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from crate_capture.audio.cut import cut_clip  # noqa: E402
from crate_capture.audio.segment import plan_segment, prepare  # noqa: E402
from tests.unit.segment.buffers import make_buffer, make_meta, mono, write_wav  # noqa: E402


def row(name, p):
    s, e = (x / p.sr for x in p.segment)
    return f"| {name} | {s:.2f} | {e:.2f} | {','.join(p.bounded_by)} | {', '.join(p.reasons) or '-'} |"


def boundaries_table():
    sr = 8000
    y, _ = make_buffer([("A", 100, "tone:220"), ("B", 80, "tone:330")], sr)
    y = mono(y)
    print("| case | seg start s | seg end s | bounded_by | reasons |\n|---|---|---|---|---|")
    cases = [
        ("T8 region 120-150", (120, 150), 0),
        ("T9 region 90-115", (90, 115), 0),
        ("B05 ring wrap bsf=7.2M, region 120-150", (120, 150), 7_200_000),
        ("B05 ring wrap bsf=7.2M, region 90-115", (90, 115), 7_200_000),
    ]
    for name, reg, bsf in cases:
        m = make_meta(len(y), sr, reg, tracks=[(0, "A"), (100, "B")], bsf=bsf)
        print(row(name + " (absolute, correct)", plan_segment(y, sr, m)))
        if bsf:
            # The bug F7 must not have: treat absolute frames as buffer-relative (ignore buffer_start_frame).
            w = copy.deepcopy(m)
            w["capture_health"]["buffer_start_frame"] = 0  # absolute frames read as buffer-relative
            print(row(name + " (WRONG: buffer-relative)", plan_segment(y, sr, w)))


def three_tone(tmp: Path):
    sr = 48000
    y, spans = make_buffer([("a", 3, "tone:220"), ("b", 3, "tone:440"), ("c", 3, "tone:880")], sr, 2)
    src = write_wav(tmp / "three.wav", y, sr)
    full = sf.read(str(src), dtype="int32", always_2d=True)[0]
    print("| cut | frames | peak Hz | sha256(PCM slice) == sha256(clip PCM) |\n|---|---|---|---|")
    for lab, (a, b) in spans.items():
        info = cut_clip(src, a, b, tmp / f"clip_{lab}.wav")
        x = sf.read(str(info.path))[0][:, 0]
        hz = np.argmax(np.abs(np.fft.rfft(x * np.hanning(len(x))))) * sr / len(x)
        want = hashlib.sha256(full[a:b].astype("<i4").tobytes()).hexdigest()
        print(f"| {lab} [{a}, {b}) | {info.frames} | {hz:.2f} | {want == info.sha256} ({want[:12]}) |")


def headers(tmp: Path):
    for sr in (44100, 48000):
        y, _ = make_buffer([("a", 2, "tone:440")], sr, 2)
        src = write_wav(tmp / f"h{sr}.wav", y, sr)
        info = cut_clip(src, 100, sr + 100, tmp / f"clip{sr}.wav")
        fi = sf.info(str(info.path))
        print(
            f"soundfile {sr}: rate={fi.samplerate} ch={fi.channels} format={fi.format} "
            f"subtype={fi.subtype} frames={fi.frames}"
        )
        raw = info.path.read_bytes()[:44]
        print(
            f"  header: RIFF={raw[:4]!r} WAVE={raw[8:12]!r} fmt_tag={int.from_bytes(raw[20:22], 'little')} "
            f"block_align={int.from_bytes(raw[32:34], 'little')} bits={int.from_bytes(raw[34:36], 'little')}"
        )
        if shutil.which("afinfo"):
            out = subprocess.run(["afinfo", str(info.path)], capture_output=True, text=True).stdout
            print(
                "  afinfo: "
                + " | ".join(
                    ln.strip()
                    for ln in out.splitlines()
                    if "Data format" in ln or "estimated duration" in ln or "audio packets" in ln
                )
            )


def big(tmp: Path) -> None:
    """Child: prepare() on a 180 s 96 kHz stereo s24 buffer; prints time and peak RSS."""
    sr = 96000
    src = tmp / "big.wav"
    meta = json.loads((tmp / "big.json").read_text())
    t0 = time.perf_counter()
    pr = prepare(src, meta, tmp / "big_clip.wav")
    t1 = time.perf_counter()
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss_mb = rss / 1e6 if sys.platform == "darwin" else rss / 1e3
    print(
        f"prepare 180 s 96 kHz stereo s24: {t1 - t0:.2f} s, peak RSS {rss_mb:.0f} MB, "
        f"segment {[round(x / sr, 2) for x in pr.plan.segment]}, reasons {pr.plan.reasons}"
    )


def cut_only(tmp: Path) -> None:
    t0 = time.perf_counter()
    cut_clip(tmp / "big.wav", 0, 180 * 96000, tmp / "cut_only.wav")
    t1 = time.perf_counter()
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    print(
        f"cut_clip alone, whole 180 s 96 kHz stereo: {t1 - t0:.2f} s, peak RSS "
        f"{(rss / 1e6 if sys.platform == 'darwin' else rss / 1e3):.0f} MB (includes interpreter + numpy)"
    )


def main():
    if len(sys.argv) == 3:
        {"big": big, "cut": cut_only}[sys.argv[1]](Path(sys.argv[2]))
        return
    tmp = Path(tempfile.mkdtemp(prefix="f7bench"))
    print("## Boundaries\n")
    boundaries_table()
    print("\n## Three-tone cut\n")
    three_tone(tmp)
    print("\n## Headers\n")
    headers(tmp)
    print("\n## 180 s 96 kHz stereo s24\n")
    sr = 96000
    y, _ = make_buffer([("A", 100, "noise"), ("gap", 2, "silence"), ("B", 78, "tone:330")], sr, 2)
    write_wav(tmp / "big.wav", y, sr)
    del y
    meta = make_meta(180 * sr, sr, (110, 170), tracks=[(0, "A"), (102, "B")], channels=2)
    (tmp / "big.json").write_text(json.dumps(meta))
    for mode in ("big", "cut"):
        subprocess.run([sys.executable, __file__, mode, str(tmp)], check=True)
    shutil.rmtree(tmp)


if __name__ == "__main__":
    main()
