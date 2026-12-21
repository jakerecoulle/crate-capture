import json,sys
from crate_capture import contracts as C
n=0;bad=[];skipped={}
def v(name,inst,label):
    global n
    n+=1
    errs=C.errors(name,inst)
    if errs: bad.append((label,name,errs[:3]))
for f in sys.argv[1:]:
  for line in open(f):
    if not line.strip(): continue
    x=json.loads(line);s=x['schema'];b=x.get('body');lab=f"{f}:{x['label']}[{x['status']}]"
    if b is None: bad.append((lab,'no JSON body',s)); continue
    if s=='error' or (s=='error-or' and x['status']>=400): v('error',b,lab)
    elif s=='events-poll':
        for e in b['events']: v('event',e,lab)
    elif s=='status': v('status',b,lab)
    elif s=='capture': v('capture',b,lab) if x['status']==200 else v('error',b,lab)
    elif s=='list':
        for c in b['captures']: v('capture',c,lab)
    elif s=='result': v('result',b,lab)
    elif s in('ready',) and x['status']>=400: v('error',b,lab)
    else: skipped[s]=skipped.get(s,0)+1
print('validated',n,'bad',len(bad),'unvalidated(no schema)',skipped)
for b in bad: print(b)
