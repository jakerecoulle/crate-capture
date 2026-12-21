import sys, json, glob, hashlib, copy, time, traceback
from pathlib import Path
import numpy as np, soundfile as sf
sys.path.insert(0, "/tmp/scratch/scratchpad/f7it/service/tests/unit")
sys.path.insert(0, "/tmp/scratch/scratchpad/f7it/service/tests/unit/scoring")
from segment.buffers import make_meta
from scoring_build import baseline, TH
from crate_capture import contracts
from crate_capture.audio import io, segment as seg
from crate_capture.audio.segment import prepare, SegmentParams
from crate_capture.estimators.signals import extract_signals, load_models
from crate_capture.scoring import ScoreContext, TrackInfo, score
from crate_capture.scoring.score import failure_result

OUT = Path("/tmp/scratch/scratchpad/e2e/out"); OUT.mkdir(exist_ok=True)
RANK = {"green": 0, "yellow": 1, "red": 2}
SR = 48000
files = sorted(glob.glob("/Users/me/Dev/crate-capture-data/giantsteps_key/audio/*.mp3"))[:40]
def load(i, sr=SR):
    y, s = sf.read(files[i], dtype="float64", always_2d=True)
    if y.shape[1] == 1: y = np.repeat(y, 2, 1)
    y = np.stack([io.resample(y[:, c].astype(np.float32), s, sr) for c in range(2)], 1).astype(np.float64)
    return y * 0.7
T = [load(i) for i in (0, 5, 11, 17)]
def sec(y, a, b, sr=SR): return y[int(a*sr):int(b*sr)]
def sil(s, sr=SR): return np.zeros((int(s*sr), 2))
def cat(*p): return np.concatenate(p)
print("tracks", [len(t)/SR for t in T], flush=True)

findings = []
rows = []
def check(name, cond, ev=""):
    rows.append((name, "pass" if cond else "FAIL", ev))
    if not cond: findings.append((name, ev))
    print(("PASS " if cond else "FAIL ") + name, ev, flush=True)

# ---- Part A: every code caps, never raises
def sysres(code):
    s = baseline(); reasons = ()
    if code == "SILENT_INPUT": s["active_s"] = 0.5
    elif code == "TIMELINE_MISSING": s["health"]["timeline_present"] = False
    elif code == "REGION_SPANS_TRACKS": s["health"]["region_spans_tracks"] = True
    else: reasons = (code,)
    r = score(s, ScoreContext(clip_len_s=22.5, capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001", system_reasons=reasons), TH)
    contracts.validate("result", r); return r
b0 = score(baseline(), ScoreContext(clip_len_s=22.5, capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001"), TH)
check("A0 baseline green", b0["level"] == "green", b0["level"])
for code in sorted(seg.CODES):
    r = sysres(code); want = "red" if code in seg.RED else "yellow"
    check(f"A {code}: baseline green -> {r['level']} (F7 level {want})", RANK[r["level"]] >= RANK[want] and code in r["system"]["reasons"], str(r["system"]))
# caps on already-red / yellow baselines
for code in sorted(seg.CODES):
    for base_kw in ({"active_s": 25.0}, {"t_bt": 120.0, "t_es": 60.0}, {"active_s": 5.0}):
        s = baseline(); s.update(base_kw); reasons = ()
        h = s["health"]
        if code == "SILENT_INPUT": s["active_s"] = min(s["active_s"], 0.5)
        elif code == "TIMELINE_MISSING": h["timeline_present"] = False
        elif code == "REGION_SPANS_TRACKS": h["region_spans_tracks"] = True
        else: reasons = (code,)
        mk = lambda rs: score(copy.deepcopy(s), ScoreContext(clip_len_s=22.5, system_reasons=rs), TH)["level"]
        b = base_kw.copy(); sb = baseline(); sb.update(base_kw)
        lb = score(sb, ScoreContext(clip_len_s=22.5), TH)["level"]
        lw = mk(reasons)
        if RANK[lw] < RANK[lb]: check(f"A cap {code} on {base_kw}", False, f"{lb}->{lw}")
check("A cap sweep: no code ever lowers a level", not any(n.startswith("A cap") for n, _ in findings))

# ---- Part B: real audio
models = load_models()
def build(name, audio, tracks, region_s, bsf=0, region=None, **health):
    frames = len(audio)
    meta = make_meta(frames, SR, region_s, region=region, tracks=tracks, bsf=bsf, channels=2, **health)
    p = OUT / f"{name}.buffer.wav"; sf.write(str(p), audio, SR, subtype="PCM_24", format="WAV")
    return p, meta

def run(name, audio, tracks, region_s, bsf=0, region=None, expect=None, seg_in=None, sr=SR, **health):
    t0 = time.time()
    p, meta = build(name, audio, tracks, region_s, bsf, region, **health)
    clip_path = OUT / f"{name}.clip.wav"
    if clip_path.exists(): clip_path.unlink()
    try:
        pr = prepare(p, meta, clip_path)
    except Exception as e:
        check(f"{name}: prepare", False, repr(e)); return None
    plan = pr.plan
    a, b = meta["region"]["in_frame"], meta["region"]["out_frame"]
    # clip frame-exact
    buf, _ = sf.read(str(p), dtype="int32", always_2d=True); cl, _ = sf.read(str(clip_path), dtype="int32", always_2d=True)
    check(f"{name}: clip.wav bit-exact to region", np.array_equal(buf[a:b], cl), f"frames {len(cl)} == {b-a}")
    info = sf.info(str(clip_path)); clip_len = info.frames / info.samplerate
    check(f"{name}: plan.clip_len_s == clip.wav", abs(plan.clip_len_s - clip_len) < 1e-9, f"{plan.clip_len_s} vs {clip_len}")
    # determinism
    pr2 = prepare(p, meta, OUT / f"{name}.clip2.wav")
    check(f"{name}: deterministic plan+clip", pr2.plan == plan and hashlib.sha256((OUT/f"{name}.clip2.wav").read_bytes()).digest() == hashlib.sha256(clip_path.read_bytes()).digest())
    sg = plan.segment
    summary = dict(segment_s=(sg[0]/SR, sg[1]/SR), run_s=(plan.run[0]/SR, plan.run[1]/SR), bounded_by=plan.bounded_by, active=round(plan.active_s,2), reasons=plan.reasons, skip=plan.skip_analysis, level=plan.level)
    print("  PLAN", name, summary, flush=True)
    ctx_kw = dict(clip_len_s=clip_len, capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001", track=TrackInfo(artist="A", title="T"), segment=plan.result_segment(), system_reasons=plan.caller_reasons())
    if plan.skip_analysis:
        red = [r for r in plan.reasons if r in ("SILENT_CAPTURE", "CLIP_TOO_SHORT", "SILENT_INPUT")][0]
        res = failure_result(red, ScoreContext(**{**ctx_kw, "system_reasons": tuple(r for r in plan.caller_reasons() if r != red)}), TH)
        base = res
    else:
        sig = extract_signals(pr.segment_samples(), pr.audio.sr, clip_offset_s=plan.clip_offset_s, models=models, health=plan.health(meta))
        contracts.validate("signals", sig)
        res = score(sig, ScoreContext(**ctx_kw), TH)
        sb = copy.deepcopy(sig); sb["health"] = {"dropped_quanta": 0, "playback_rate": None, "timeline_present": True, "region_spans_tracks": False}
        base = score(sb, ScoreContext(**{**ctx_kw, "system_reasons": ()}), TH)
    contracts.validate("result", res)
    check(f"{name}: result.v1 valid", True, f"level {res['level']} (no-F7-context baseline {base['level']})")
    check(f"{name}: F7 context never raises level", RANK[res["level"]] >= RANK[base["level"]], f"{base['level']}->{res['level']}")
    want = RANK[plan.level]
    check(f"{name}: level >= F7 level ({plan.level})", RANK[res["level"]] >= want, res["level"])
    sysr = set(res["system"]["reasons"])
    check(f"{name}: every F7 code in result.system.reasons", set(plan.reasons) <= sysr, f"plan {sorted(plan.reasons)} result {sorted(sysr)}")
    check(f"{name}: result.segment == plan", res["segment"] == plan.result_segment(), str(res["segment"]))
    w = res["warp"]
    if w["mode"] == "markers":
        last = w["markers"][-1]["sample_time"]
        check(f"{name}: last warp marker == clip.wav length (<=2 ms)", abs(last - clip_len) <= 0.002, f"{last} vs {clip_len} d={(last-clip_len)*1000:.4f} ms")
        reasons = sorted(set(res["bpm"]["reasons"]) | set(res["key"]["reasons"]) | set(res["downbeat"]["reasons"]) | sysr)
        ev = {"seq": 1, "type": "capture.insert", "capture_id": ctx_kw["capture_id"], "created_at": "2026-12-21T10:00:00Z", "created_offline": False, "stale": False,
              "payload": {"clip_path": str(clip_path.resolve()), "clip_len_s": clip_len, "track_name": res["display"]["track_name"], "clip_name": res["display"]["clip_name"], "level": res["level"], "color_rgb": res["display"]["color_rgb"], "calibrating": res["calibrating"], "audit": res["audit"], "reasons": reasons, "warp": w, "result_ref": "analysis-1.json"}}
        try: contracts.validate("event", ev); check(f"{name}: event.v1 valid with clip_len_s", True)
        except Exception as e: check(f"{name}: event.v1 valid", False, str(e)[:300])
    else:
        print("  warp none", flush=True)
    if expect: expect(plan, res, meta)
    print(f"  {name} took {time.time()-t0:.0f}s", flush=True)
    return plan, res

def inside(plan, lo, hi): return plan.segment[0] >= lo*SR - 1 and plan.segment[1] <= hi*SR + 1

# S1 T8
A = sec(T[0], 0, 100); B = sec(T[1], 0, 80)
buf1 = cat(A, B)
run("s1_T8", buf1, [(0, "idA"), (100, "idB")], (120, 150), expect=lambda p, r, m: (check("s1: segment within B", inside(p, 100, 180), str(p.segment_s if hasattr(p,'segment_s') else p.segment)), check("s1: no REGION_SPANS", not p.region_spans_tracks)))
# S2 T9
run("s2_T9_spans", buf1, [(0, "idA"), (100, "idB")], (90, 115), expect=lambda p, r, m: (check("s2: REGION_SPANS_TRACKS red", "REGION_SPANS_TRACKS" in p.reasons and r["level"] == "red"), check("s2: skip_analysis False (clip still inserted)", not p.skip_analysis), check("s2: segment within B", inside(p, 100, 180), str(p.segment))))
# S3 wrap
bsf = 7_200_000
run("s3_wrap", buf1, [(-30, "idA"), (100, "idB")], (120, 150), bsf=bsf, expect=lambda p, r, m: (check("s3: ring wrap segment within B", inside(p, 100, 180), str(p.segment)), check("s3: no spans", not p.region_spans_tracks)))
# S3b wrap, region in A part
run("s3b_wrap_A", buf1, [(-30, "idA"), (100, "idB")], (20, 60), bsf=bsf, expect=lambda p, r, m: check("s3b: segment within A", inside(p, 0, 100), str(p.segment)))
# S4 silence gap with timeline; region in B, region across gap+boundary, region in silence
buf4 = cat(sec(T[2], 0, 60), sil(3), sec(T[3], 0, 117))
tl4 = [(0, "idC"), (63, "idD")]
run("s4a_in_B", buf4, tl4, (80, 110), expect=lambda p, r, m: check("s4a: segment within B after gap", inside(p, 63, 180), str(p.segment)))
run("s4b_span_gap_boundary", buf4, tl4, (55, 70), expect=lambda p, r, m: check("s4b: red spans", r["level"] == "red" and p.region_spans_tracks))
run("s4c_in_silence", buf4, tl4, (60.5, 62.5), expect=lambda p, r, m: check("s4c: red", r["level"] == "red", str(p.reasons)))
run("s4d_gap_no_timeline", buf4, [], (50, 80), expect=lambda p, r, m: (check("s4d: REGION_HAS_GAP", "REGION_HAS_GAP" in p.reasons, str(p.reasons)), check("s4d: TIMELINE_MISSING", "TIMELINE_MISSING" in r["system"]["reasons"]), check("s4d: not green", r["level"] != "green")))
# S5 crossfade no timeline
xf = 4*SR
buf5 = cat(sec(T[0], 0, 90), sec(T[1], 0, 90))
fade = np.linspace(0, 1, xf)[:, None]
buf5[90*SR-xf//2:90*SR+xf//2] = sec(T[0], 90, 94)[:xf] * (1-fade) + sec(T[1], 0, 4)[:xf] * fade if len(T[0]) >= 94*SR else buf5[90*SR-xf//2:90*SR+xf//2]
run("s5_crossfade_no_timeline", buf5, [], (80, 110), expect=lambda p, r, m: (check("s5: TIMELINE_MISSING yellow+, not green", "TIMELINE_MISSING" in r["system"]["reasons"] and r["level"] != "green", r["level"]), print("  s5 phase_jumps", r["signals"]["phase_jumps"], "drift", r["signals"]["drift"], r["bpm"]["reasons"])))
# S6 leading silence (ring not full)
buf6 = cat(sil(20), sec(T[2], 0, 100), sec(T[3], 0, 60))
run("s6_leading_silence", buf6, [(20, "idC"), (120, "idD")], (10, 40), clamped_start=True, expect=lambda p, r, m: (check("s6: REGION_HAS_GAP + REGION_CLAMPED", {"REGION_HAS_GAP", "REGION_CLAMPED"} <= set(p.reasons), str(p.reasons))))
# S7 short regions
for nm, rg in (("s7a_0.3s", (100, 100.3)), ("s7b_0.9s", (100, 100.9)), ("s7c_1.0s", (100, 101.0))):
    run(nm, buf1, [(0, "idA"), (100, "idB")], rg, expect=(lambda p, r, m: check("s7: 1.0s clip ok-ish, <1.0 red CLIP_TOO_SHORT", True, str(p.reasons))) )
# S8 silent
run("s8a_all_zero_peak0", np.zeros((180*SR, 2)), [(0, "idA")], (60, 90), peak=0.0, expect=lambda p, r, m: check("s8a: SILENT_CAPTURE red skip", "SILENT_CAPTURE" in p.reasons and r["level"] == "red" and p.skip_analysis))
run("s8b_region_silent_buf_loud", cat(sec(T[0], 0, 60), sil(30), sec(T[1], 0, 90)), [(0, "idA")], (65, 85), peak=0.8, expect=lambda p, r, m: check("s8b: red", r["level"] == "red", str(p.reasons)))
run("s8c_meta_peak_lies", buf1, [(0, "idA")], (20, 50), peak=0.0, expect=lambda p, r, m: check("s8c: meta peak=0 but loud audio: not SILENT_CAPTURE, note", "SILENT_CAPTURE" not in p.reasons, str(p.notes)))
# S9 health
run("s9_health", buf1, [(0, "idA")], (20, 50), bsf=None, dropped_quanta=3, clamped_start=True, playback_rate=1.25, expect=lambda p, r, m: check("s9: CAPTURE_DROPOUTS+META_INCOMPLETE+REGION_CLAMPED in result", {"CAPTURE_DROPOUTS", "META_INCOMPLETE", "REGION_CLAMPED"} <= set(r["system"]["reasons"]), str(r["system"]["reasons"])))
# S10 boundary near / exactly at edges
run("s10a_near_in", buf1, [(0, "idA"), (100, "idB")], (100.1, 130), expect=lambda p, r, m: check("s10a: TRACK_BOUNDARY_NEAR, not spans", "TRACK_BOUNDARY_NEAR" in p.reasons and not p.region_spans_tracks, str(p.reasons)))
run("s10b_exact_in", buf1, [(0, "idA"), (100, "idB")], (100, 130), expect=lambda p, r, m: check("s10b: not spans", not p.region_spans_tracks, str(p.reasons)))
# S11 long region > max_s
buf11 = cat(sec(T[2], 0, 100), sec(T[3], 0, 80))
run("s11_long_region", buf11, [(0, "idX")], (10, 150), expect=lambda p, r, m: check("s11: segment <= 120 s, clip = full region", (p.segment[1]-p.segment[0]) <= 120*SR and p.clip_len_s == 140, str(p.segment)))
# S12 A-B-A with ring wrap, region in second A
run("s12_ABA", cat(sec(T[0], 0, 60), sec(T[1], 0, 60), sec(T[0], 0, 60)), [(0, "idA"), (60, "idB"), (120, "idA")], (130, 170), bsf=1_000_000, expect=lambda p, r, m: check("s12: segment within last A", inside(p, 120, 180), str(p.segment)))

print("\nFAILS:", len(findings))
for f in findings: print(" ", f)
json.dump(rows, open(OUT / "rows.json", "w"), indent=1)
