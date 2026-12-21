from crate_capture.scoring.agree import key_rel
from crate_capture.scoring.keys import parse_key
T=["C","Db","D","Eb","E","F","F#","G","Ab","A","Bb","B"]
bad=0
def pc(k): return T.index(k.split()[0]), k.split()[1]
names=[f"{t} {m}" for t in T for m in ("major","minor")]
for a in names:
  for b in names:
    (ta,ma),(tb,mb)=pc(a),pc(b)
    if a==b: e="same"
    elif ma!=mb and ((ma=="major" and (ta-3)%12==tb) or (ma=="minor" and (ta+3)%12==tb)): e="relative"
    elif ma!=mb and ta==tb: e="parallel"
    elif ma==mb and (ta-tb)%12 in (5,7): e="fifth"
    else: e="other"
    g=key_rel(parse_key(a),parse_key(b))
    if g!=e: bad+=1; print(a,b,e,g) if bad<10 else None
print("mismatches",bad)
for a,b in [("C# minor","Db minor"),("A# major","Bb major"),("Gb major","F# major"),("D#","Eb")]:
    try: print(a,b,parse_key(a),parse_key(b))
    except Exception as e: print(a,b,"EXC",e)
