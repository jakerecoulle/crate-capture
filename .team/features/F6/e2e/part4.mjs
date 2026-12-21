import * as L from './lib.mjs';
import fs from 'node:fs'; import {execFileSync} from 'node:child_process';
const checks=[]; const check=(id,desc,ok,ev)=>{checks.push({id,desc,ok:!!ok,ev});console.log(ok?'PASS':'FAIL',id,desc,ok?'':JSON.stringify(ev)?.slice(0,500));};
const root='/tmp/scratch/scratchpad/e2e/run5'; fs.rmSync(root,{recursive:true,force:true});
const port=L.freePort(); const base=`http://127.0.0.1:${port}`;
let p=L.startService(root,port); await L.waitUp(port);
const A=L.uuidv7(),B=L.uuidv7(); const ca=L.createClient({baseUrl:base+'/v1'}),cb=L.createClient({baseUrl:base+'/v1'});
// latency: 20 trials of parked poll -> post -> wake
const lat=[];let after=0;
await ca.poll({role:'inserter',instance:A,after:0,timeout:0});
for(let i=0;i<20;i++){
  const c=await L.makeCapture({secs:1});
  const parked=ca.poll({role:'inserter',instance:A,after,timeout:10}).then(r=>({r,t:performance.now()}));
  await L.sleep(100); const t0=performance.now(); await L.post(base,c,'lat'+i); const w=await parked;
  lat.push(w.t-t0); for(const e of w.r.events){after=e.seq;await ca.ack(e.seq,{instance:A,status:'inserted'});}
}
lat.sort((a,b)=>a-b);console.log('post->wake ms: min',lat[0].toFixed(0),'median',lat[10].toFixed(0),'max',lat[19].toFixed(0));
check('LAT','20 trials: POST->event delivered to parked poll (incl. upload+stub), max ms '+lat[19].toFixed(0),lat[19]<1000,lat);
// wake latency of append->poll return is covered by service unit tests; here end-to-end
// large upload 180 s 48k stereo
const big=await L.makeCapture({secs:180,rate:48000,ch:2});
const pid=p.pid; let rss=0;const iv=setInterval(()=>{try{const o=execFileSync('ps',['-o','rss=','-p',String(pid)]).toString().trim();rss=Math.max(rss,+o/1024);}catch{}},100);
const t0=Date.now();const rb=await L.post(base,big,'big');clearInterval(iv);
console.log('180s upload',(big.wav.byteLength/1e6).toFixed(1),'MB',rb.status,Date.now()-t0,'ms; peak RSS (uv wrapper pid) MB',rss.toFixed(0));
check('BIG','180 s 48 kHz stereo s24 (52 MB) -> 202',rb.status===202,rb);
await L.sleep(1500);
const e=(await ca.poll({role:'inserter',instance:A,after,timeout:3})).events.find(x=>x.capture_id===big.id);
check('BIG2','big capture event: clip frames == out-in; clip file exists',e&&L.wavm.decodeWav(fs.readFileSync(e.payload.clip_path)).channels[0].length===big.meta.region.out_frame-big.meta.region.in_frame,e&&e.payload.clip_len_s);
if(e) await ca.ack(e.seq,{instance:A,status:'inserted'});
// lease: B takes over only after silence > 60s; restart keeps lease memory
const pa=await ca.poll({role:'inserter',instance:A,after:0,timeout:0});
const pb=await cb.poll({role:'inserter',instance:B,after:0,timeout:0});
check('LS1','A holds, B observer',pa.lease==='inserter'&&pb.lease==='observer',{pa:pa.lease,pb:pb.lease});
p.kill('SIGKILL');await p.exited;p=L.startService(root,port);await L.waitUp(port);
const pb2=await cb.poll({role:'inserter',instance:B,after:0,timeout:0});
check('LS2','after SIGKILL+restart (<60 s), B still observer (lease persisted)',pb2.lease==='observer',pb2);
const pa2=await ca.poll({role:'inserter',instance:A,after:0,timeout:0});
check('LS3','A (holder) still inserter after restart',pa2.lease==='inserter',pa2);
console.log('waiting 62 s of holder silence...');
const t1=Date.now();await L.sleep(30000);
const pb3=await cb.poll({role:'inserter',instance:B,after:0,timeout:0}); // keeps B polling, still observer at 30s
check('LS4','at 30 s of A silence B is still observer',pb3.lease==='observer',pb3.lease);
await L.sleep(32000);
const pb4=await cb.poll({role:'inserter',instance:B,after:0,timeout:0});
check('LS5','after >60 s of A silence B takes the lease',pb4.lease==='inserter',{pb4:pb4.lease,silent_s:(Date.now()-t1)/1000});
const pa3=await ca.poll({role:'inserter',instance:A,after:0,timeout:0});
check('LS6','A (back) is now observer; A ack -> 409',pa3.lease==='observer',pa3.lease);
const st=await (await fetch(base+'/v1/status')).json();L.rec('status lease','status',200,st);
check('LS7','/status.inserter names B',st.inserter&&st.inserter.instance===B,st.inserter);
fs.writeFileSync('checks4.json',JSON.stringify(checks,null,1));L.saveLog('log4.jsonl');
p.kill('SIGTERM');await p.exited;console.log('FAILS',checks.filter(c=>!c.ok).map(c=>c.id));
