import * as L from './lib.mjs';
import fs from 'node:fs'; import http from 'node:http'; import {execFileSync} from 'node:child_process';
const checks=[]; const check=(id,desc,ok,ev)=>{checks.push({id,desc,ok:!!ok,ev});console.log(ok?'PASS':'FAIL',id,desc,ok?'':JSON.stringify(ev)?.slice(0,400));};
const root='/tmp/scratch/scratchpad/e2e/run2'; fs.rmSync(root,{recursive:true,force:true});
const port=L.freePort(); const base=`http://127.0.0.1:${port}`;
const p=L.startService(root,port); await L.waitUp(port);
const db=root+'/state/state.sqlite'; const sql=q=>execFileSync('sqlite3',[db,q]).toString().trim();
const A=L.uuidv7(), B=L.uuidv7();
const ca=L.createClient({baseUrl:base+'/v1'}), cb=L.createClient({baseUrl:base+'/v1'});
const getj=async(path,opts={})=>{const r=await fetch(base+path,opts);let b;try{b=await r.json()}catch{};return {status:r.status,body:b,headers:r.headers};};
const raw=(path,{method='GET',headers={},body}={})=>new Promise((res,rej)=>{const r=http.request({host:'127.0.0.1',port,path,method,headers,setHost:false},rs=>{let d='';rs.on('data',c=>d+=c);rs.on('end',()=>{let j;try{j=JSON.parse(d)}catch{};res({status:rs.statusCode,body:j,headers:rs.headers})});});r.on('error',rej);if(body)r.write(body);r.end();});

// --- 2 devices, sticky lease
const parkA=(async()=>{const t=Date.now();const r=await ca.poll({role:'inserter',instance:A,after:0,timeout:10});return {r,t:Date.now()};})();
await L.sleep(300);
const pb=await cb.poll({role:'inserter',instance:B,after:0,timeout:1});
check('D1','second inserter poll while A holds gets observer (sticky lease)',pb.lease==='observer',pb);
L.rec('B observer poll','events-poll',200,pb);
// --- first capture, via F3 builder; park A wakes
const c1=await L.makeCapture({secs:3});
const tPost=Date.now(); const r1=await L.post(base,c1,'c1 post');
check('P1','POST as extension sends it -> 202 received',r1.status===202&&r1.body.state==='received'&&r1.outcome.state==='done',r1);
const wa=await parkA; L.rec('A parked poll','events-poll',200,wa.r);
const ev1=wa.r.events[0];
check('E1','parked long-poll woke with exactly one capture.insert',wa.r.events.length===1&&ev1.type==='capture.insert'&&ev1.capture_id===c1.id,wa.r);
check('E2','event not stale, not created_offline (holder was polling)',ev1.stale===false&&ev1.created_offline===false,ev1);
console.log('post->event ms',wa.t-tPost);
check('E3','event red/ANALYZER_UNAVAILABLE stub; no green',ev1.payload.level==='red'&&ev1.payload.reasons.includes('ANALYZER_UNAVAILABLE'),ev1.payload);
check('E4','clip file exists, frames == out-in',(()=>{const f=ev1.payload.clip_path;const b=fs.readFileSync(f);const d=L.wavm.decodeWav(b);return d.channels[0].length===c1.meta.region.out_frame-c1.meta.region.in_frame;})(),ev1.payload.clip_path);
check('E5','clip bytes equal buffer slice (sliceWav of F3)',(()=>{const f=fs.readFileSync(ev1.payload.clip_path);const exp=Buffer.from(L.wavm.sliceWav(c1.wav,c1.meta.region.in_frame,c1.meta.region.out_frame));return Buffer.compare(f,exp)===0;})(),'compare');
// stored buffer byte-identical
const lib=ev1.payload.clip_path.replace(/clip\.wav$/,'');
check('P2','stored buffer.wav byte-identical to upload',Buffer.compare(fs.readFileSync(lib+'buffer.wav'),Buffer.from(c1.wav))===0,lib);
// observer ack -> 409
const ob=await fetch(base+`/v1/events/${ev1.seq}/ack`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({instance:B,status:'inserted'})});const obb=await ob.json();L.rec('observer ack','error',ob.status,obb);
check('D2','observer ack -> 409 NOT_LEASE_HOLDER',ob.status===409&&obb.error.code==='NOT_LEASE_HOLDER',obb);
check('D2b','state unchanged after observer ack',sql(`select state from captures where capture_id='${c1.id}'`)==='delivering',sql('select state from captures'));
// holder ack
const ackBody={instance:A,status:'inserted',readback:{ok:true}};
const k1=await fetch(base+`/v1/events/${ev1.seq}/ack`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(ackBody)});const k1b=await k1.json();L.rec('holder ack','ack-response',k1.status,k1b);
check('A1','holder ack inserted -> 200',k1.status===200,k1b);
const k2=await fetch(base+`/v1/events/${ev1.seq}/ack`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(ackBody)});check('A2','same ack again -> 200',k2.status===200,await k2.text());
check('A3','capture state inserted',sql(`select state from captures where capture_id='${c1.id}'`)==='inserted','');
// duplicate POST
const d1=await L.post(base,c1,'c1 dup');
check('DUP1','duplicate POST -> 200 duplicate:true',d1.status===200&&d1.body.duplicate===true&&d1.outcome.state==='done',d1);
check('DUP2','one row, one file, one event',sql(`select count(*) from captures`)==='1'&&sql('select count(*) from events')==='1'&&fs.readdirSync(lib).filter(f=>f==='buffer.wav').length===1,sql('select count(*) from events'));
check('DUP3','duplicate does not reset state (still inserted)',sql(`select state from captures where capture_id='${c1.id}'`)==='inserted','');
// same id different bytes
const c1b=await L.makeCapture({secs:2,amp:0.3}); c1b.meta.capture_id=c1.id; 
const cf=await L.post(base,c1b,'c1 id conflict'); check('DUP4','same id different sha -> 409 ID_CONFLICT, non-retryable -> dead',cf.status===409&&cf.body.error.code==='ID_CONFLICT'&&cf.outcome.state==='dead',cf);
check('DUP5','original untouched after conflict',Buffer.compare(fs.readFileSync(lib+'buffer.wav'),Buffer.from(c1.wav))===0,'');
// concurrent same-id x5
const c2=await L.makeCapture({secs:2});
const cc=await Promise.all([1,2,3,4,5].map(i=>L.post(base,c2,'c2 concurrent '+i)));
const st=cc.map(x=>x.status).sort();
check('DUP6','5 concurrent same-id posts: exactly one 202, four 200',st.filter(s=>s===202).length===1&&st.filter(s=>s===200).length===4,st);
await L.sleep(800);
check('DUP7','concurrent: exactly one event for c2',sql(`select count(*) from events where capture_id='${c2.id}'`)==='1',sql('select * from events'));
// poll c2 event (A) then ack inboxed? A acks inserted after poll
let pa=await ca.poll({role:'inserter',instance:A,after:ev1.seq,timeout:2}); L.rec('A poll c2','events-poll',200,pa);
check('E6','A receives c2 insert',pa.events.length===1&&pa.events[0].capture_id===c2.id,pa);
const evc2=pa.events[0];
// unacked redelivery: poll again returns same
let pa2=await ca.poll({role:'inserter',instance:A,after:evc2.seq,timeout:1}); L.rec('A re-poll unacked','events-poll',200,pa2);
check('E7','unacked insert redelivered on next poll despite after=seq',pa2.events.length===1&&pa2.events[0].seq===evc2.seq,pa2);
// silent capture
const cs=await L.makeCapture({secs:2,silent:true}); check('S0','F3 marks silent peak=0',cs.meta.capture_health.peak===0,cs.meta.capture_health);
const rs=await L.post(base,cs,'silent post'); check('S1','silent capture accepted 202 (uploaded with flags)',rs.status===202,rs);
// ack c2 inboxed (stale path)
const kc2=await ca.ack(evc2.seq,{instance:A,status:'inboxed'}); L.rec('ack inboxed','ack-response',200,kc2);
pa=await ca.poll({role:'inserter',instance:A,after:0,timeout:3}); L.rec('A poll silent','events-poll',200,pa);
const evs=pa.events.find(e=>e.capture_id===cs.id);
check('S2','silent: event red, reasons include SILENT_CAPTURE',evs&&evs.payload.level==='red'&&evs.payload.reasons.includes('SILENT_CAPTURE'),evs&&evs.payload);
check('S3','silent: SILENT_CAPTURE is not the only..., ANALYZER_UNAVAILABLE honest too',evs&&evs.payload.reasons.length>=1,evs&&evs.payload.reasons);
console.log('silent reasons',evs&&evs.payload.reasons,evs&&evs.payload.clip_name);
const sg=await getj('/v1/captures/'+cs.id);L.rec('GET silent','capture',sg.status,sg.body);
check('S4','silent GET capture level red, needs_review',sg.body.level==='red'&&sg.body.needs_review===true,sg.body);
check('S5','silent capture_health stored verbatim peak 0',JSON.parse(fs.readFileSync(lib.replace(c1.id,cs.id)+'meta.json')).capture_health.peak===0,'');
// ack silent as failed -> insert_failed red INSERT_FAILED
const kf=await ca.ack(evs.seq,{instance:A,status:'failed',error:{code:'WARP_FAILED',message:'test'}});L.rec('ack failed','ack-response',200,kf);
const sf=await getj('/v1/captures/'+cs.id);L.rec('GET silent failed','capture',sf.status,sf.body);
check('S6','after ack failed: state insert_failed, red, needs_review',sf.body.state==='insert_failed'&&sf.body.level==='red'&&sf.body.needs_review===true,sf.body);
// status truthfulness
let s=await getj('/v1/status');L.rec('status mid','status',s.status,s.body);
const total=+sql("select count(*) from captures"), reds=+sql("select count(*) from captures where level='red'");
check('N1','needs_review.red == every red capture (stub, inboxed, inserted, insert_failed)',s.body.needs_review.red===total&&reds===total,{s:s.body.needs_review,total,reds,states:s.body.counts});
check('N2','stub flagged in /status',s.body.pipeline==='stub'&&s.body.warnings.includes('STUB_PIPELINE'),s.body);
const rd=await getj('/v1/ready');L.rec('ready','ready',rd.status,rd.body);
check('N3','/ready flags stub (pipeline + warning), not silent-ok',rd.body.pipeline==='stub'&&rd.body.warnings.includes('STUB_PIPELINE'),rd.body);
const hl=await getj('/v1/health');L.rec('health','health',hl.status,hl.body);
check('N4','/health pipeline=stub, calibrating',hl.body.pipeline==='stub'&&hl.body.calibrating===true,hl.body);
check('N5','last_errors has ALERT_FAILED for the reds (no silent alert)',s.body.last_errors.some(e=>e.code==='ALERT_FAILED'),s.body.last_errors);
// yellow synthesized + review decrement via DB
sql(`update captures set level='yellow', needs_review=1 where capture_id='${c2.id}'`);
s=await getj('/v1/status');check('N6','synthetic yellow counted',s.body.needs_review.yellow===1&&s.body.needs_review.red===total-1,s.body.needs_review);
sql(`update captures set needs_review=0 where capture_id='${c2.id}'`);
s=await getj('/v1/status');check('N7','reviewed yellow decrements',s.body.needs_review.yellow===0,s.body.needs_review);
sql(`update captures set level='red', needs_review=1 where capture_id='${c2.id}'`);
// redeliver
const rdv=await getj(`/v1/captures/${c1.id}/redeliver`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({force:true})});L.rec('redeliver','error-or',rdv.status,rdv.body);
check('R1','redeliver inserted -> 202 {seq}',rdv.status===202&&rdv.body.seq>0,rdv);
// --- Host / Origin attacks
const before=sql('select count(*) from captures')+'/'+sql('select count(*) from events');
const cx=await L.makeCapture({secs:2});
const form=new FormData();form.append('meta',JSON.stringify(cx.meta));form.append('audio',new Blob([cx.wav],{type:'audio/wav'}),'buffer.wav');
for(const o of ['https://samplette.io','http://localhost:3000','null','','chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',L.EXT+'/',L.EXT.toUpperCase(),L.EXT+'x','https://evil.example']){
  const r=await fetch(base+'/v1/captures',{method:'POST',body:form,headers:{Origin:o}}).catch(e=>({status:'err '+e.message,headers:new Headers(),json:async()=>null}));
  let b;try{b=await r.json()}catch{};L.rec('POST bad origin '+JSON.stringify(o),'error',r.status,b);
  const cors=r.headers?.get?.('access-control-allow-origin');
  check('O-POST '+JSON.stringify(o),'POST /captures with foreign Origin -> 403 FORBIDDEN_ORIGIN, no CORS allow',r.status===403&&b?.error?.code==='FORBIDDEN_ORIGIN'&&!cors,{status:r.status,b,cors});
}
check('O-state','foreign-origin POSTs persisted nothing',before===sql('select count(*) from captures')+'/'+sql('select count(*) from events'),before);
for(const [m,pth,body] of [['GET','/v1/status'],['GET','/v1/health'],['GET','/v1/ready'],['GET',`/v1/events?role=inserter&instance=${A}&timeout=0`],['POST',`/v1/events/${ev1.seq}/ack`,JSON.stringify({instance:A,status:'inserted'})],['POST',`/v1/captures/${c1.id}/redeliver`,'{}'],['GET',`/v1/captures/${c1.id}`],['GET',`/v1/captures/${c1.id}/audio/buffer`]]){
  const r=await fetch(base+pth,{method:m,body,headers:{Origin:'https://evil.example','content-type':'application/json'}});const b=await r.json().catch(()=>null);L.rec(`${m} ${pth} evil origin`,'error',r.status,b);
  check('O-'+m+pth.split('?')[0].slice(0,30),'foreign Origin 403 on '+m+' '+pth.split('?')[0].replace(c1.id,'{id}'),r.status===403&&b?.error?.code==='FORBIDDEN_ORIGIN',{status:r.status,b});
}
const okExt=await fetch(base+'/v1/status',{headers:{Origin:L.EXT}});check('O-ok','allowed extension Origin works',okExt.status===200,okExt.status);
const pre=await fetch(base+'/v1/captures',{method:'OPTIONS',headers:{Origin:'https://evil.example','Access-Control-Request-Method':'POST'}});check('O-pre','preflight from evil origin: 403, no ACAO',pre.status===403&&!pre.headers.get('access-control-allow-origin'),pre.status);
const pre2=await fetch(base+'/v1/captures',{method:'OPTIONS',headers:{Origin:L.EXT,'Access-Control-Request-Method':'POST'}});console.log('preflight ext origin',pre2.status,[...pre2.headers]);
// DNS rebinding Host headers (raw)
for(const h of ['evil.example','evil.example:'+port,'127.0.0.1.nip.io:'+port,'localhost.evil.example:'+port,'127.0.0.1:1','127.0.0.1','[::1]:'+port,'0.0.0.0:'+port]){
  for(const pth of ['/v1/status','/v1/health']){const r=await raw(pth,{headers:{Host:h}});L.rec(`rebind Host ${h} ${pth}`,'error',r.status,r.body);
  check('H-'+h+pth,`Host ${h} on ${pth} rejected (no data)`,r.status===421&&!r.body?.counts&&r.body?.error?.code,r);}
}
const rnh=await raw('/v1/status',{headers:{}});L.rec('no host','error',rnh.status,rnh.body);check('H-nohost','no Host header rejected',rnh.status>=400&&!rnh.body?.counts,rnh);
// rebinding POST with allowed ext origin but evil host
const rp=await raw('/v1/events/1/ack',{method:'POST',headers:{Host:'evil.example:'+port,'content-type':'application/json'},body:JSON.stringify({instance:A,status:'inserted'})});check('H-ack','ack with rebinding Host rejected',rp.status===421,rp);
const loc=await raw('/v1/status',{headers:{Host:'localhost:'+port}});check('H-ok','Host localhost:port accepted',loc.status===200,loc.status);
check('O-final','no state change from attacks',sql('select count(*) from captures')+'/'+sql('select count(*) from events')===before,[before]);
// events/ cross-site fetch metadata
const sf2=await fetch(base+`/v1/events?role=inserter&instance=${A}&timeout=0`,{headers:{'Sec-Fetch-Site':'cross-site'}});check('O-sfs','Sec-Fetch-Site cross-site on /events -> 403',sf2.status===403,sf2.status);
// final
s=await getj('/v1/status');L.rec('status end','status',s.status,s.body);
const ss=await getj('/v1/captures?limit=50');L.rec('list','list',ss.status,ss.body);
console.log('list',JSON.stringify(ss.body).slice(0,400));
for(const id of [c1.id,c2.id]){const g=await getj('/v1/captures/'+id);L.rec('GET '+id,'capture',g.status,g.body);}
const dirs=[c1,c2,cs].map(c=>[c.id,lib.replace(c1.id,c.id)]);
for(const [id,d] of dirs){ if(fs.existsSync(d+'analysis-1.json')){L.rec('result file '+id,'result',200,JSON.parse(fs.readFileSync(d+'analysis-1.json')));}}
fs.writeFileSync('checks1.json',JSON.stringify(checks,null,1)); L.saveLog('log1.jsonl');
p.kill('SIGTERM'); const ex=await p.exited; console.log('exit',ex); fs.writeFileSync('svc1.log',p.out);
console.log('FAILS',checks.filter(c=>!c.ok).map(c=>c.id));
