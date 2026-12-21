import copy, math, json
from crate_capture import contracts
from crate_capture.scoring import *
import sys; sys.path.insert(0,"tests/unit/scoring")
from scoring_build import baseline, TH
def sc(s,L=22.5,**k): 
    r=score(s,ScoreContext(clip_len_s=L,capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001",**k),TH); contracts.validate("result",r); return r
def show(tag,r): print(tag,r["level"],r["bpm"]["level"],r["bpm"]["reasons"],r["bpm"]["value"],r["bpm"]["warp_bpm"],r["display"]["clip_name"],r["warp"]["mode"])
# 1 near-duplicate beats, severe drift
s=baseline(); s["drift"]=0.08
for beats in ([0.412,1.0,1.0], [0.412,1.0,1.0000001], [0.412,1.0,1.0000004,1.0000009], [0.5,0.5]):
    s["beats_clip_s"]=beats
    try: r=sc(s); ms=r["warp"].get("markers"); inc=all(q["sample_time"]>p["sample_time"] and q["beat_time"]>p["beat_time"] for p,q in zip(ms,ms[1:])) if ms else None; print("dup",beats,r["warp"]["mode"],"strict",inc, ms)
    except Exception as e: print("dup",beats,"EXC",type(e).__name__,e)
# 2 NaN / inf
for path,v in [("t_bt",float("nan")),("c_es",float("inf")),("drift",float("-inf"))]:
    s=baseline(); s[path]=v; r=sc(s); print("nan",path,r["level"],r["system"]["reasons"],r["display"]["clip_name"],r["warp"])
s=baseline()
for v in (float("nan"),):
    try: r=score(s,ScoreContext(clip_len_s=v),TH); print("nan clip_len",r["level"],r["system"]["reasons"])
    except Exception as e: print("nan clip_len EXC",e)
# validate False with garbage
for bad in ({}, {"schema":"signals/1"}):
    for val in (True,False):
        try: r=score(bad,ScoreContext(clip_len_s=5),TH,validate=val); print("garbage",val,r["level"])
        except Exception as e: print("garbage validate",val,type(e).__name__)
# 3 t_es null and notes
s=baseline(); s["t_es"]=None; s["notes"]=["T_ES_IMPLAUSIBLE"]; show("es null",sc(s))
s=baseline(); s["t_bt"]=None; s["t_es"]=120; show("bt null",sc(s))
s=baseline(); s["t_bt"]=None;s["t_es"]=None; show("none",sc(s))
# 4 octave band
for bt,es,meta in [(85.7,85.7,None),(85.7,85.7,85.7),(171.4,171.4,None),(94.97,94.9,None),(95.04,95.0,None),(95.5,95.5,None),(69.96,70,None),(70.0,70.0,None),(85,85,170),(170,170,85),(85,170,None),(34,34,None)]:
    s=baseline(); s["t_bt"]=bt;s["t_es"]=es;s["t_meta"]=meta; s["beats_clip_s"]=[0.4+i*60/bt for i in range(100)]; show(f"band {bt},{es},{meta}",sc(s))
# 5 conflicts
for bt,es,meta in [(120,80,None),(120,80,120),(120,80,80),(120,80,119),(120,80,150),(34.3,101.7,34.3),(100,204,208),(100,204,None),(100,140,140)]:
    s=baseline(); s["t_bt"]=bt;s["t_es"]=es;s["t_meta"]=meta; show(f"split {bt},{es},{meta}",sc(s))
# 6 tiny clip / anchor at end
for L,anc in [(0.0,0.4),(0.4,0.412),(0.413,0.412),(0.5,0.412),(1e-9,0)]:
    s=baseline(); s["downbeat"]["anchor_s"]=anc
    try: r=sc(s,L=L); show(f"clip {L} anchor {anc}",r); print("   ",r["warp"])
    except Exception as e: print("clip",L,"EXC",type(e).__name__,e)
