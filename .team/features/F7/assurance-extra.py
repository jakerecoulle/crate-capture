import sys, time, resource, hashlib, copy
from pathlib import Path
import numpy as np, soundfile as sf
sys.path.insert(0, "/tmp/scratch/scratchpad/f7it/service/tests/unit")
from segment.buffers import make_meta, make_buffer
from crate_capture.audio import io, segment as seg
from crate_capture.audio.segment import prepare
from crate_capture.audio.cut import CutError
O = Path("/tmp/scratch/scratchpad/e2e/out2"); O.mkdir(exist_ok=True)
def go(name, sr, ch, st, region_s, tracks=(), pieces=None, **kw):
    pieces = pieces or [("a", 60, "tone:440"), ("b", 60, "tone:880"), ("c", 60, "tone:1320")]
    y, sp = make_buffer(pieces, sr, ch)
    p = O / f"{name}.wav"; sf.write(str(p), y, sr, subtype=st, format="WAV")
    m = make_meta(len(y), sr, region_s, tracks=tracks, channels=ch, **kw)
    c = O / f"{name}.clip.wav"
    if c.exists(): c.unlink()
    pr = prepare(p, m, c)
    a, b = m["region"]["in_frame"], m["region"]["out_frame"]
    dt = "float32" if st == "FLOAT" else "int32"
    x, _ = sf.read(str(p), dtype=dt, always_2d=True); z, _ = sf.read(str(c), dtype=dt, always_2d=True)
    i = sf.info(str(c))
    print(name, "exact", np.array_equal(x[a:b], z), "sr", i.samplerate == sr, i.subtype, i.channels, "reasons", pr.plan.reasons, "clip_len", pr.plan.clip_len_s, i.frames / i.samplerate, flush=True)
    return pr
for sr in (44100, 48000, 88200, 96000):
    go(f"r{sr}", sr, 2, "PCM_24", (50.123, 80.456), tracks=[(0, "A"), (60, "B"), (120, "C")])
go("s16mono", 44100, 1, "PCM_16", (70, 100), tracks=[(0, "A"), (60, "B")])
go("f32", 48000, 2, "FLOAT", (70, 100), tracks=[(0, "A"), (60, "B")])
go("ch6", 48000, 6, "PCM_24", (70, 100), tracks=[(0, "A"), (60, "B")])
# 1.0 s boundaries mid-tone
for L in (0.99, 1.0, 1.01, 1.5):
    r = go(f"len{L}", 48000, 2, "PCM_24", (70, 70 + L), tracks=[(0, "A"), (60, "B")])
# errors
y, _ = make_buffer([("a", 30, "tone:440")], 48000, 2); p = O / "err.wav"; sf.write(str(p), y, 48000, subtype="PCM_24", format="WAV")
def expect_err(name, meta, path=p):
    try:
        prepare(path, meta, O / "err.clip.wav"); print("ERR-NOT-RAISED", name)
    except Exception as e: print("error ok", name, type(e).__name__, str(e)[:80])
base = make_meta(len(y), 48000, (5, 10), tracks=[(0, "A")], channels=2)
for nm, f in (("out>frames", lambda m: m["region"].update(out_frame=len(y) + 1)), ("in>=out", lambda m: m["region"].update(in_frame=500, out_frame=500)),
              ("in<0", lambda m: m["region"].update(in_frame=-5)), ("frames mismatch", lambda m: m["audio"].update(frames=len(y) - 1)),
              ("sr mismatch", lambda m: m["audio"].update(sample_rate=44100)), ("neg bsf", lambda m: m["capture_health"].update(buffer_start_frame=-1)),
              ("ts float frame", lambda m: m["timeline"].__setitem__(0, {**m["timeline"][0], "frame": 1.5}))):
    m = copy.deepcopy(base); f(m); expect_err(nm, m)
t = O / "trunc.wav"; t.write_bytes(p.read_bytes()[:-200000]); expect_err("truncated", base, t)
g = O / "garbage.wav"; g.write_bytes(b"RIFF" + b"\0" * 100); expect_err("garbage", base, g)
expect_err("missing file", base, O / "nope.wav")
# existing different clip.wav
c = O / "reuse.clip.wav"; c.write_bytes(b"junk"); prepare(p, base, c); print("replaced junk clip ok", sf.info(str(c)).frames)
# perf 180 s 96k stereo s24
y, _ = make_buffer([("a", 90, "noise"), ("b", 90, "tone:300")], 96000, 2); p2 = O / "big.wav"; sf.write(str(p2), y, 96000, subtype="PCM_24", format="WAV")
m = make_meta(len(y), 96000, (100, 150), tracks=[(0, "A"), (90, "B")], channels=2)
t0 = time.time(); prepare(p2, m, O / "big.clip.wav"); print("perf 180s/96k/stereo/s24 prepare %.2fs peakRSS %.0f MB" % (time.time() - t0, resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e6))
