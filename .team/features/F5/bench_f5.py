"""F5 bench: score N random signals_v1 dicts + contract examples; time, schema validity, oracle agreement."""
import collections, json, random, statistics, sys, time
from pathlib import Path
sys.path.insert(0, "tests/unit/scoring")
from test_properties import oracle_green, KEYS
from crate_capture import contracts
from crate_capture.scoring import ScoreContext, load_thresholds, score

th = load_thresholds()
rng = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 7)
N = int(sys.argv[1]) if len(sys.argv) > 1 else 10000
MODE = sys.argv[3] if len(sys.argv) > 3 else "random"
o = lambda p, f: None if rng.random() < p else f()

def rand_sig():
    bt = o(0.1, lambda: rng.uniform(30, 240))
    es = (bt * rng.choice([1, 1, 1.005, 2, .5, 1.5, 1/1.5])) if bt and rng.random() < .7 else o(.2, lambda: rng.uniform(30, 240))
    base = rng.choice([x for x in (bt, es) if x] or [None])
    meta = (base * rng.choice([1, 1.01, 1.03, 2, .5, 1.4])) if base and rng.random() < .5 else None
    sk1 = o(.1, lambda: rng.choice(KEYS)); es_k = sk1 if sk1 and rng.random() < .6 else o(.1, lambda: rng.choice(KEYS))
    a = bt or es; nb = rng.randint(0, 400)
    return {"schema": "signals/1", "active_s": rng.uniform(0, 200), "n_beats": nb, "t_bt": bt, "t_es": es,
        "c_es": o(.1, lambda: rng.uniform(0, 5.32)), "drift": o(.1, lambda: rng.uniform(0, .08)), "ibi_cv": None,
        "phase_jumps": rng.randint(0, 3),
        "downbeat": {"n": rng.randint(0, 40), "spacing_mode": o(.1, lambda: rng.choice([1, 2, 3, 4, 4, 4, 5])),
                     "spacing_share": o(.1, lambda: rng.uniform(.5, 1)), "anchor_s": rng.uniform(0, 2), "beats_per_bar": 4},
        "sk_top": [[sk1, .4], [rng.choice(KEYS), .2]] if sk1 else [],
        "sk_margin": rng.uniform(0, .4) if sk1 else None, "sk_vote": rng.uniform(.3, 1) if sk1 else None,
        "es_key": [es_k, .7] if es_k else None, "t_meta": meta,
        "k_meta": rng.choice([None, None, sk1, es_k, rng.choice(KEYS)]),
        "health": {"dropped_quanta": rng.choice([0] * 9 + [2]), "playback_rate": rng.choice([None] * 8 + [1.0, 1.25]),
                   "timeline_present": rng.random() < .9, "region_spans_tracks": rng.random() < .05},
        "beats_clip_s": [] if a is None else [0.2 + i * 60 / a for i in range(min(nb, 300))], "lsfit": None}

from scoring_build import sig as near
def near_green():
    """Baseline perfect green with each field perturbed with probability 0.15 (realistic, mostly-good clips)."""
    t = rng.uniform(60, 180)
    ch = {"t_bt": t, "t_es": t * rng.uniform(.99, 1.01), "beats_clip_s": [0.4 + i * 60 / t for i in range(120)],
          "downbeat__anchor_s": 0.4}
    pert = {"active_s": lambda: rng.uniform(5, 40), "c_es": lambda: rng.uniform(1, 2), "drift": lambda: rng.uniform(0, .06),
            "phase_jumps": lambda: rng.randint(0, 3), "t_meta": lambda: t * rng.choice([1.005, 1.03, 2, .5]),
            "t_es": lambda: t * rng.choice([2, .5, 1.5, 1.025]), "sk_margin": lambda: rng.uniform(0, .15),
            "sk_vote": lambda: rng.uniform(.4, .8), "es": lambda: rng.choice(KEYS), "k_meta": lambda: rng.choice(["D minor", "F major", "A minor"]),
            "downbeat__spacing_mode": lambda: rng.choice([1, 2, 3]), "health__dropped_quanta": lambda: 1,
            "health__playback_rate": lambda: rng.choice([1.0, 1.25])}
    for k, f in pert.items():
        if rng.random() < .15: ch[k] = f()
    return near(**ch)
sigs = [near_green() if MODE == "near" else rand_sig() for _ in range(N)]
examples = [json.loads(p.read_text()) for p in sorted(Path("../contracts/examples/valid").glob("signals.*.json"))]
times, levels, reasons, bad, mism = [], collections.Counter(), collections.Counter(), 0, 0
for s in sigs + examples:
    c = ScoreContext(clip_len_s=rng.uniform(2, 180), capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d%04x" % rng.getrandbits(16))
    t0 = time.perf_counter(); r = score(s, c, th); times.append(time.perf_counter() - t0)
    if contracts.errors("result", r): bad += 1
    if (r["level"] == "green") != all(oracle_green(s, c.clip_len_s).values()): mism += 1
    levels[r["level"]] += 1
    for d in ("bpm", "key", "downbeat", "system"): reasons.update(r[d]["reasons"])
# validation off (pure scoring cost)
t0 = time.perf_counter()
for s in sigs[:2000]: score(s, ScoreContext(clip_len_s=30.0), th, validate=False)
pure = (time.perf_counter() - t0) / 2000
times.sort()
print(f"scored {len(times)} ({MODE} {N} + {len(examples)} contract examples)")
print(f"per call incl. signals validation: median {statistics.median(times)*1e3:.3f} ms, p99 {times[int(.99*len(times))]*1e3:.3f} ms, max {times[-1]*1e3:.3f} ms")
print(f"per call without validation: {pure*1e3:.3f} ms")
print(f"schema-invalid results: {bad}; oracle mismatches (green iff all conditions): {mism}")
print("levels:", dict(levels))
print("distinct reason codes seen:", len(reasons))
print("top reasons:", reasons.most_common(12))
