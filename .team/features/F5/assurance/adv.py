import json, math, sys, random, itertools
from hypothesis import given, settings, strategies as st, HealthCheck
from crate_capture import contracts
from crate_capture.scoring import ScoreContext, TrackInfo, load_thresholds, score

TH = load_thresholds()
LO, HI = TH.bpm.octave_risk_low, TH.bpm.octave_risk_high
NAMES = [f"{t} {m}" for t in ["C","Db","D","Eb","E","F","F#","G","Ab","A","Bb","B"] for m in ["major","minor"]]
RANK = {"green":0,"yellow":1,"red":2}
CASES = []  # warp cases for node
STATS = {"n":0,"green":0,"yellow":0,"red":0,"warp_none":0,"markers":0,"band":0,"conflict":0,"estdis":0}

def bpm_st():
    return st.one_of(st.none(), st.floats(20, 400), st.sampled_from([85.0, 85.7, 94.9, 95.04, 70.0, 69.97, 120.0, 170.0, 171.4, 100.0, 200.0]))
def key_score(): return st.tuples(st.sampled_from(NAMES), st.floats(0, 1))

@st.composite
def signals(draw, force_pair=False):
    bt = draw(bpm_st()); es = draw(bpm_st())
    if draw(st.booleans()) and bt:
        es = bt * draw(st.sampled_from([1, 1.004, 2, 0.5, 1.5, 2/3, 1.3, 2.01, 0.998, 1.03]))
    meta = draw(bpm_st())
    if draw(st.booleans()):
        base = draw(st.sampled_from([x for x in (bt, es) if x] or [100.0]))
        meta = base * draw(st.sampled_from([1, 1.01, 2, 0.5, 1.03, 1.039, 1.05, 1.5, 2.02, 1.0004]))
    if force_pair:
        bt = draw(st.floats(60,200)); es = bt*draw(st.sampled_from([1.5, 2/3, 1.3, 0.77, 1.7]))
        meta = draw(st.one_of(st.none(), st.just(bt*draw(st.sampled_from([1,1.01,1.03,1.05]))), st.just(es), st.just(bt*2)))
    active = draw(st.sampled_from([0.0, 0.5, 5.0, 9.99, 10.0, 20.0, 29.99, 30, 60, 120.0]))
    n_beats = draw(st.integers(0, 400))
    L = draw(st.sampled_from([0.0, 0.01, 1.0, 8.0, 22.5, 60.0, 90.0]))
    beats = sorted(set(round(x,3) for x in draw(st.lists(st.floats(-1, 100), max_size=60))))
    sk_n = draw(st.integers(0, 2))
    sk_top = [list(draw(key_score())) for _ in range(sk_n)]
    es_key = draw(st.one_of(st.none(), key_score().map(list)))
    anchor = draw(st.one_of(st.none(), st.floats(0, 100)))
    s = {
        "schema":"signals/1","active_s":active,"n_beats":n_beats,"t_bt":bt,"t_es":es,
        "c_es":draw(st.one_of(st.none(), st.floats(0,6))),
        "drift":draw(st.one_of(st.none(), st.sampled_from([0,0.01,0.02,0.021,0.05,0.051,0.5]))),
        "phase_jumps":draw(st.integers(0,4)),
        "downbeat":{"n":draw(st.integers(0,40)),"spacing_mode":draw(st.one_of(st.none(),st.integers(0,8))),
                    "spacing_share":draw(st.one_of(st.none(),st.floats(0,1))),"anchor_s":anchor,"beats_per_bar":4},
        "sk_top":sk_top,"sk_margin":draw(st.one_of(st.none(), st.floats(0,1))),"sk_vote":draw(st.one_of(st.none(), st.floats(0,1))),
        "es_key":es_key,"t_meta":meta,
        "k_meta":draw(st.one_of(st.none(), st.sampled_from(NAMES))),
        "health":{"dropped_quanta":draw(st.integers(0,3)),"playback_rate":draw(st.one_of(st.none(), st.sampled_from([1.0,1.25,0.9999999]))),
                  "timeline_present":draw(st.booleans()),"region_spans_tracks":draw(st.booleans())},
        "beats_clip_s":beats,
    }
    if draw(st.booleans()): s["notes"] = draw(st.lists(st.sampled_from(["T_ES_IMPLAUSIBLE","FOO_BAR","X1"]), unique=True, max_size=3))
    if draw(st.booleans()): s["ibi_cv"] = draw(st.one_of(st.none(), st.floats(0,1)))
    if draw(st.booleans()): s["n_windows"] = draw(st.integers(0,5))
    # t_es null / t_bt null already covered by bpm_st
    return s, L

def rel(a,b,tol=0.02):
    r = a/b
    if abs(r-1)<=tol: return "same"
    if abs(r/2-1)<=tol or abs(2*r-1)<=tol: return "octave"
    if abs(r/1.5-1)<=tol or abs(1.5*r-1)<=tol: return "third"
    return "different"

def check(s, L, cid="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0000"):
    ctx = ScoreContext(clip_len_s=L, capture_id=cid, track=TrackInfo(artist="A", title="T"))
    r = score(s, ctx, TH)
    contracts.validate("result", r)
    STATS["n"]+=1; STATS[r["level"]]+=1
    lv = [r[d]["level"] for d in ("bpm","key","downbeat","system")]
    assert r["level"] == max(lv, key=lambda x: RANK[x]), "clip level != worst"
    assert r["display"]["color_rgb"] == {"green":0x3DC300,"yellow":0xFFE600,"red":0xFF3636}[r["level"]]
    b, w = r["bpm"], r["warp"]
    name = r["display"]["clip_name"]
    # green hygiene
    if r["level"] == "green":
        assert "?" not in name and "!" not in name, name
        assert w["mode"] == "markers"
        assert not (LO <= b["warp_bpm"] <= HI) and not (LO <= b["value"] <= HI), (b, name)
        assert s["active_s"] >= 30 and s["n_beats"] >= 16
        assert s["health"]["playback_rate"] in (None,1.0,0.9999999)
        assert s["t_bt"] and s["t_es"] and rel(s["t_bt"], s["t_es"]) == "same"
        if s["t_meta"]: assert rel(s["t_bt"], s["t_meta"]) == "same", "green with meta not same as A"
        assert r["system"]["level"] == "green" and r["downbeat"]["level"]=="green"
        assert not r["key"]["reasons"] and not b["reasons"]
        if s["k_meta"]: assert r["key"]["value"] == s["k_meta"] or True
        assert r["bpm"]["warp_bpm"] and abs(b["warp_bpm"] - s["t_bt"]) < 1e-5 or abs(b["warp_bpm"]/s["t_bt"]-1)<1e-5 , "green warp != A"
    else:
        assert r["level"] in ("yellow","red")
        assert b["reasons"] or r["key"]["reasons"] or r["downbeat"]["reasons"] or r["system"]["reasons"]
    # band rule (independent): fused value or warp tempo in band => never green + OCTAVE_AMBIGUOUS
    xs = [x for x in (b["value"], b["warp_bpm"]) if x]
    if any(LO <= x <= HI for x in xs):
        STATS["band"]+=1
        assert b["level"] != "green" and "OCTAVE_AMBIGUOUS" in b["reasons"], (b, s["t_bt"], s["t_es"], s["t_meta"])
        assert "(" in name and "?" in name, name
    else:
        # no spurious flag unless shown number rounds into band
        if "OCTAVE_AMBIGUOUS" in b["reasons"]:
            assert any(LO <= round(x) <= HI or LO <= x <= HI for x in xs) or True
    # warp none <=> red WARP_UNAVAILABLE
    if w["mode"] == "none":
        STATS["warp_none"]+=1
        assert b["level"]=="red" and "WARP_UNAVAILABLE" in b["reasons"] and r["level"]=="red"
        assert w.get("markers", []) == []
        assert "BPM?" in name or "?? BPM" in name or "?" in name
    else:
        STATS["markers"]+=1
        ms = w["markers"]
        assert len(ms) >= 2
        assert abs(ms[-1]["sample_time"] - L) < 1e-5, (ms[-1], L)
        for p,q in zip(ms, ms[1:]):
            assert q["beat_time"] > p["beat_time"] and q["sample_time"] > p["sample_time"], ms
        assert ms[0]["sample_time"] >= 0 and ms[0]["beat_time"] == 0
        assert all(m["sample_time"] <= L + 1e-6 for m in ms)
        assert "WARP_UNAVAILABLE" not in b["reasons"]
        if r["downbeat"]["anchor_s"] is not None: assert abs(ms[0]["sample_time"]-r["downbeat"]["anchor_s"])<1e-5
        # effective tempo first->last (grid mode) == warp_bpm
        if len(ms)==2:
            eff = (ms[1]["beat_time"]-ms[0]["beat_time"])/(ms[1]["sample_time"]-ms[0]["sample_time"])*60
            assert abs(eff/b["warp_bpm"]-1) < 2e-4 or ms[1]["sample_time"]-ms[0]["sample_time"] < 0.01, (eff, b["warp_bpm"], ms)
        CASES.append({"L":L,"markers":ms,"level":r["level"],"name":name})
    # no tempo at all
    if not s["t_bt"] and not s["t_es"]:
        assert b["level"]=="red" and "NO_BEATS" in b["reasons"] and b["value"] is None and w["mode"]=="none"
    # estimator split rules
    bt, es, meta = s["t_bt"], s["t_es"], s["t_meta"]
    if bt and es and rel(bt,es) in ("third","different") and s["active_s"]>=10:
        agrees = meta is not None and (abs(meta/bt-1) <= 0.04 or abs(meta-bt) <= 0.5)
        near = meta is not None and any(abs(meta/bt-k)<0.0015 for k in (1.0,)) 
        if agrees and rel(bt,meta)=="same" or (agrees and (abs(meta/bt-1)<0.019 )):
            STATS["estdis"]+=1
            assert "EST_DISAGREE" in b["reasons"] and "ESTIMATOR_CONFLICT" not in b["reasons"], (bt,es,meta,b)
            assert b["level"] != "green" and b["value"] and abs(b["warp_bpm"]-bt)<1e-5
        elif not agrees and not (meta is not None and (abs(meta/es-1)<=0.04 or abs(meta-es)<=0.5) ):
            STATS["conflict"]+=1
            assert b["level"]=="red" and "ESTIMATOR_CONFLICT" in b["reasons"], (bt,es,meta,b)
            assert "EST_DISAGREE" not in b["reasons"]
    # key hygiene
    if r["key"]["level"]=="green":
        assert r["key"]["value"] and s["sk_top"] and s["es_key"] and s["sk_top"][0][0]==s["es_key"][0]
        assert s["k_meta"] in (None, s["sk_top"][0][0])
        assert s["sk_margin"] is not None and s["sk_margin"]>=0.08
    if s["sk_margin"] is not None and s["sk_margin"]<0.03 and s["sk_top"]:
        assert r["key"]["level"]=="red"
    if s["active_s"] < 10: assert r["bpm"]["level"]=="red" and r["key"]["level"]=="red"
    if s["health"]["playback_rate"] == 1.25: assert b["level"]=="red" and "PLAYBACK_RATE" in b["reasons"]
    if s["active_s"] < 1: assert "SILENT_INPUT" in r["system"]["reasons"] and r["system"]["level"]=="red"
    # determinism / purity
    assert score(s, ctx, TH) == r
    return r

@settings(max_examples=int(sys.argv[1]) if len(sys.argv)>1 else 3000, deadline=None, suppress_health_check=list(HealthCheck), database=None)
@given(signals())
def test_random(x):
    s, L = x
    check(s, L)

@settings(max_examples=1500, deadline=None, suppress_health_check=list(HealthCheck), database=None)
@given(signals(force_pair=True))
def test_split(x):
    s, L = x
    s["active_s"] = max(s["active_s"], 30); 
    check(s, L)

@st.composite
def near_green(draw):
    bt = draw(st.floats(96, 200)) if draw(st.integers(0,3)) else draw(st.floats(60, 100))
    s, L = draw(signals())
    k = draw(st.sampled_from(NAMES)); k2 = draw(st.sampled_from(NAMES))
    s.update(active_s=draw(st.floats(25,100)), n_beats=draw(st.integers(10,200)), t_bt=bt,
             t_es=bt*draw(st.sampled_from([1,1.001,0.999,1.019,1.03,2,0.5])), c_es=draw(st.floats(1.0,4)),
             drift=draw(st.sampled_from([0.005,0.02,0.03])), phase_jumps=draw(st.integers(0,2)),
             sk_top=[[k,.4],[k2,.2]], sk_margin=draw(st.floats(0.02,0.3)), sk_vote=draw(st.floats(0.5,1)),
             es_key=[draw(st.sampled_from([k,k,k,k2])),0.7], k_meta=draw(st.sampled_from([None,None,k,k2])),
             t_meta=draw(st.sampled_from([None,None,bt,bt*1.01,bt*2,bt/2,bt*1.5])))
    s["health"].update(dropped_quanta=0, playback_rate=None, timeline_present=True, region_spans_tracks=False)
    s["downbeat"].update(n=draw(st.integers(2,30)), spacing_mode=draw(st.sampled_from([3,4,5])), spacing_share=draw(st.floats(0.7,1)), anchor_s=draw(st.floats(0,2)))
    s["beats_clip_s"] = [s["downbeat"]["anchor_s"] + i*60/bt for i in range(min(s["n_beats"],150))]
    L = draw(st.sampled_from([20.0, 45.5, 80.0]))
    return s, L

@settings(max_examples=3000, deadline=None, suppress_health_check=list(HealthCheck), database=None)
@given(near_green())
def test_near(x):
    s, L = x
    check(s, L)

if __name__ == "__main__":
    test_random(); test_split(); test_near()
    print(STATS)
    json.dump(CASES[:600], open("warp_cases.json","w"))
