import json, copy
from crate_capture import contracts
from crate_capture.scoring import *
TH=load_thresholds()
D=json.load(open("/tmp/scratch/scratchpad/adv/f4/signals.json"))
cases=[]
out=[]
for n,v in D.items():
    for tag,meta in (("nometa",None),("meta_true",v["truth"]["true_bpm"]),("meta_x2",(v["truth"]["true_bpm"] or 0)*2 or None)):
        s=copy.deepcopy(v["signals"]); s["t_meta"]=meta
        L=v["clip_len_s"]
        contracts.validate("signals",s)
        r=score(s,ScoreContext(clip_len_s=L,capture_id="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001"),TH)
        contracts.validate("result",r)
        b=r["bpm"]
        print(f"{n:22s}{tag:10s}true={v['truth']['true_bpm']} {r['level']:6s} bpm={b['level']}{b['reasons']} warp={b['warp_bpm'] and round(b['warp_bpm'],2)} key={r['key']['level']}{r['key']['reasons']} dn={r['downbeat']['level']} | {r['display']['clip_name']}")
        # R1: green must be right
        t=v["truth"]["true_bpm"]
        if r["level"]=="green":
            assert t and abs(b["warp_bpm"]/t-1)<0.02, ("GREEN WRONG BPM",n)
            if v["truth"].get("true_key"): pass
        if r["warp"]["mode"]=="markers": cases.append({"L":L,"markers":r["warp"]["markers"],"level":r["level"],"name":r["display"]["clip_name"]})
json.dump(cases,open("/tmp/scratch/scratchpad/adv/warp_cases.json","w"))
print(len(cases))
