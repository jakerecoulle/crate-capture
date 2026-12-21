import random, json, sys
sys.argv=[sys.argv[0]]
sys.path.insert(0,'.')
import adv
from adv import *
random.seed(5)
bad=0; g=0; cases=[]
for i in range(1500):
    bt=random.uniform(96,240); k=random.choice(NAMES)
    s,L=None,random.choice([20.0,45.5,80.0])
    anchor=random.uniform(0,3)
    s={"schema":"signals/1","active_s":random.uniform(30,100),"n_beats":random.randint(16,300),"t_bt":bt,"t_es":bt*random.uniform(0.985,1.015),
       "c_es":random.uniform(1.5,5),"drift":random.uniform(0,0.02),"phase_jumps":random.randint(0,1),
       "downbeat":{"n":random.randint(3,30),"spacing_mode":4,"spacing_share":random.uniform(0.8,1),"anchor_s":anchor,"beats_per_bar":4},
       "sk_top":[[k,.4],[random.choice(NAMES),.1]],"sk_margin":random.uniform(0.08,0.5),"sk_vote":random.uniform(0.6,1),"es_key":[k,.8],
       "t_meta":random.choice([None,bt*random.uniform(.99,1.01)]),"k_meta":random.choice([None,k]),
       "health":{"dropped_quanta":0,"playback_rate":random.choice([None,1.0]),"timeline_present":True,"region_spans_tracks":False},
       "beats_clip_s":[anchor+j*60/bt for j in range(40)],"n_windows":3,"notes":random.choice([[],["T_ES_IMPLAUSIBLE"]])}
    r=check(s,L)
    if r["level"]!="green":
        bad+=1
        if bad<4: print(r["level"],r["bpm"],r["key"]["reasons"],r["downbeat"],r["system"], s["t_meta"],s["t_bt"],s["t_es"])
    else: g+=1
print("green",g,"not green",bad)
json.dump(adv.CASES[:2500], open("warp_cases_pos.json","w"))
print(len(adv.CASES))
