import * as L from './lib.mjs';
import fs from 'node:fs'; import path from 'node:path'; import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
const checks=[]; const check=(id,desc,ok,ev)=>{checks.push({id,desc,ok:!!ok,ev});console.log(ok?'PASS':'FAIL',id,desc,ok?'':JSON.stringify(ev)?.slice(0,500));};
const root='/tmp/scratch/scratchpad/e2e/run3'; fs.rmSync(root,{recursive:true,force:true});
const db=root+'/state/state.sqlite'; const sql=q=>execFileSync('sqlite3',[db,q]).toString().trim();
const port=L.freePort(); const base=`http://127.0.0.1:${port}`;
let p;
async function up(env={}){p=L.startService(root,port,env);await L.waitUp(port);}
async function kill9(){p.kill('SIGKILL');await p.exited;}
const dev=L.uuidv7(); const cl=L.createClient({baseUrl:base+'/v1'});
function libDirs(){const out=[];const r=root+'/lib';if(!fs.existsSync(r))return out;for(const y of fs.readdirSync(r))for(const m of fs.readdirSync(r+'/'+y)){const d=r+'/'+y+'/'+m;if(!fs.statSync(d).isDirectory())continue;for(const c of fs.readdirSync(d))out.push(d+'/'+c);}return out;}
function findTmp(){try{return fs.readdirSync(root+'/lib/.tmp');}catch{return []}}
async function waitSettled(ms=15000){const t=Date.now();for(;;){const n=+sql("select count(*) from captures where state in ('received','analyzing')");if(n===0)return true;if(Date.now()-t>ms)return false;await L.sleep(100);}}
const mk=[];
// ---- Chaos A: SIGKILL during concurrent ingest, 5 rounds
await up();
const allAcked=new Map(), allCaps=new Map();
for(let round=0;round<5;round++){
  const caps=[];for(let i=0;i<10;i++)caps.push(await L.makeCapture({secs:8+i%3*4,rate:i%2?44100:48000,amp:0.2+0.05*i}));
  caps.forEach(c=>allCaps.set(c.id,c));
  const acked=[];const results=[];
  const posts=caps.map(c=>L.post(base,c,'chaos'+round).then(r=>{if(r.status===202||r.status===200)acked.push(c.id);results.push(r.status);}).catch(e=>results.push('conn')));
  await L.sleep(40+Math.floor(Math.random()*260)); await kill9();
  await Promise.allSettled(posts);
  acked.forEach(id=>allAcked.set(id,round));
  console.log(`round ${round}: acked ${acked.length}/10 before SIGKILL; results`,results.join(','));
  await up();
  // all acked captures present with intact bytes
  let lost=[],corrupt=[];
  for(const id of acked){const c=allCaps.get(id);const row=sql(`select dir||'|'||sha256 from captures where capture_id='${id}'`);if(!row){lost.push(id);continue;}const [dir,sha]=row.split('|');if(!fs.existsSync(dir+'/buffer.wav')||crypto.createHash('sha256').update(fs.readFileSync(dir+'/buffer.wav')).digest('hex')!==c.sha)corrupt.push(id);}
  check(`CA${round}-lost`,`round ${round}: zero acked captures lost (${acked.length} acked)`,lost.length===0,lost);
  check(`CA${round}-intact`,`round ${round}: acked buffer.wav byte-identical (sha)`,corrupt.length===0,corrupt);
  // client retry for the unacked ones (extension outbox retries)
  const retry=[];for(const c of caps)if(!acked.includes(c.id)){const r=await L.post(base,c,'retry'+round);retry.push(r.status);}
  check(`CA${round}-retry`,`round ${round}: retry of unacked -> 202/200`,retry.every(s=>s===202||s===200),retry);
  check(`CA${round}-settled`,`round ${round}: queue drained to delivering (no capture stuck received/analyzing)`,await waitSettled(),sql("select state,count(*) from captures group by 1"));
  // no orphan dirs / tmp
  const rows=+sql('select count(*) from captures');const dirs=libDirs().length;
  check(`CA${round}-orphans`,`round ${round}: library dirs (${dirs}) == rows (${rows}), no tmp files`,dirs===rows&&findTmp().length===0,{dirs,rows,tmp:findTmp()});
  check(`CA${round}-oneevent`,`round ${round}: exactly one capture.insert per capture`,sql("select count(*) from (select capture_id,count(*) c from events where type='capture.insert' group by 1 having c<>1)")==='0'&&sql("select count(*) from events where type='capture.insert'")===String(rows),sql("select count(*), count(distinct capture_id) from events"));
}
// device drains everything & acks
let polled=0,seen=new Set();
for(let i=0;i<40;i++){const r=await cl.poll({role:'inserter',instance:dev,after:0,timeout:1});if(!r.events.length)break;for(const e of r.events){seen.add(e.capture_id);await cl.ack(e.seq,{instance:dev,status:e.stale?'inboxed':'inserted'});polled++;}}
check('CA-drain','device received and acked an event for every capture (incl. acked-before-kill)',seen.size===allCaps.size&&[...allAcked.keys()].every(id=>seen.has(id)),{seen:seen.size,caps:allCaps.size});
check('CA-final','all captures in a final state after acks',sql("select count(*) from captures where state not in ('inserted','inboxed')")==='0',sql("select state,count(*) from captures group by 1"));
const sCA=await (await fetch(base+'/v1/status')).json();L.rec('status after chaos A','status',200,sCA);
check('CA-status','needs_review.red == count of reds after chaos (all stub)',sCA.needs_review.red===allCaps.size,sCA.needs_review);
await kill9();
// ---- Chaos B: fault points, deterministic
for(const point of ['upload_mid','after_rename','after_commit','stub_analyzing','after_event_append']){
  const cap=await L.makeCapture({secs:20,amp:0.4});
  await up({CRATE_FAULT:point});
  const r=await L.post(base,cap,'fault '+point).catch(e=>({status:'conn',err:String(e)}));
  const dead=await Promise.race([p.exited,L.sleep(6000).then(()=>null)]);
  const killed=dead&&dead.s==='SIGKILL';
  if(!killed){await kill9();}
  check('CB-'+point+'-kill','fault '+point+': service died by SIGKILL (post result '+r.status+')',killed,{dead,r:r.status});
  const tmpAtKill=findTmp().length;
  const ackedBefore=(r.status===202||r.status===200);
  await up();
  const row=sql(`select state from captures where capture_id='${cap.id}'`);
  if(point==='upload_mid'){check('CB-upload_mid','mid-upload kill: .tmp had '+tmpAtKill+' partial file(s) at kill; after restart: no row, tmp swept, no 202',row===''&&!ackedBefore&&tmpAtKill>=1&&findTmp().length===0,{row,r:r.status,tmpAtKill,tmp:findTmp()});}
  else if(point==='after_rename'){check('CB-after_rename','kill between rename and commit: no row, no 202, no orphan file blocking retry',row===''&&!ackedBefore,{row,r:r.status});}
  else if(point==='after_commit'){check('CB-after_commit','kill after commit before 202: row exists (client never saw ack)',row!==''&&!ackedBefore,{row,r:r.status});}
  const r2=await L.post(base,cap,'retry after '+point);
  const want=point==='after_commit'||point==='stub_analyzing'||point==='after_event_append'?200:202;
  check('CB-'+point+'-retry',`retry after ${point} -> ${want}`,r2.status===want,r2);
  await waitSettled();
  const evn=sql(`select count(*) from events where capture_id='${cap.id}' and type='capture.insert'`);
  check('CB-'+point+'-event','exactly one capture.insert for the capture',evn==='1',evn);
  check('CB-'+point+'-orph','no orphan dirs/tmp',libDirs().length===+sql('select count(*) from captures')&&findTmp().length===0,{d:libDirs().length,tmp:findTmp()});
  const st=sql(`select state from captures where capture_id='${cap.id}'`);check('CB-'+point+'-state','capture ends delivering (not stuck)',st==='delivering',st);
  await kill9();
}
fs.writeFileSync('checks2.json',JSON.stringify(checks,null,1));L.saveLog('log2.jsonl');
console.log('FAILS',checks.filter(c=>!c.ok).map(c=>c.id));
