import * as L from './lib.mjs';
import fs from 'node:fs'; import {execFileSync} from 'node:child_process';
const checks=[]; const check=(id,desc,ok,ev)=>{checks.push({id,desc,ok:!!ok,ev});console.log(ok?'PASS':'FAIL',id,desc,ok?'':JSON.stringify(ev)?.slice(0,500));};
const root='/tmp/scratch/scratchpad/e2e/run4'; fs.rmSync(root,{recursive:true,force:true});
const db=root+'/state/state.sqlite'; const sql=q=>execFileSync('sqlite3',[db,q]).toString().trim();
const port=L.freePort(); const base=`http://127.0.0.1:${port}`; let p;
const up=async(env={})=>{p=L.startService(root,port,env);await L.waitUp(port);};
const caps=[];for(let i=0;i<10;i++)caps.push(await L.makeCapture({secs:1,amp:0.3+0.02*i}));
await up();
await Promise.all(caps.map(c=>L.post(base,c,'backlog')));
await L.sleep(1500); p.kill('SIGKILL'); await p.exited;
// Reproduce the post-crash backlog (rows committed 'received', no result, no event: same as CRATE_FAULT=after_commit would leave 10 times over)
sql("update captures set state='received',level=NULL,result=NULL,result_ref=NULL,needs_review=0,clip_len_s=NULL,attempts=0,last_event_seq=NULL,last_error=NULL; delete from events; update cursors set seq=0,delivered_seq=0,lease_instance=NULL,lease_seen_at=NULL,last_poll_at=NULL; delete from instances; delete from errors;");
for(const [id,dir] of sql("select capture_id||'|'||dir from captures").split('\n').map(x=>x.split('|'))){for(const f of fs.readdirSync(dir))if(f!=='buffer.wav'&&f!=='meta.json')fs.rmSync(dir+'/'+f,{recursive:true,force:true});}
check('BQ0','backlog of 10 captures in state received, no events',sql("select count(*) from captures where state='received'")==='10'&&sql('select count(*) from events')==='0','');
const rows=sql("select capture_id||'|'||state||'|'||dir from captures order by created_at").split('\n').filter(Boolean).map(r=>r.split('|'));
const [missing,corrupt,trunc,zero,...good]=rows;
fs.rmSync(missing[2]+'/buffer.wav');                                    // missing
{const f=corrupt[2]+'/buffer.wav';const b=fs.readFileSync(f);fs.writeFileSync(f,Buffer.concat([b.subarray(0,44),Buffer.alloc(b.length-44,0xAB).subarray(0,b.length-60)]));} // header ok, data short & garbage
{const f=trunc[2]+'/buffer.wav';const b=fs.readFileSync(f);fs.writeFileSync(f,b.subarray(0,20));}                                   // truncated inside header
{const f=zero[2]+'/buffer.wav';fs.writeFileSync(f,Buffer.alloc(0));}                                                              // zero-length
await up();   // no fault
const dev=L.uuidv7(), cl=L.createClient({baseUrl:base+'/v1'});
const t0=Date.now();for(;;){const n=+sql("select count(*) from captures where state in ('received','analyzing')");if(!n)break;if(Date.now()-t0>20000)break;await L.sleep(100);}
const settled=+sql("select count(*) from captures where state in ('received','analyzing')")===0;
check('BQ2','queue moved on: nothing stuck received/analyzing after restart ('+(Date.now()-t0)+' ms)',settled,sql("select state,count(*) from captures group by 1"));
const poll=await cl.poll({role:'inserter',instance:dev,after:0,timeout:3});L.rec('poll backlog','events-poll',200,poll);
const byId=Object.fromEntries(poll.events.map(e=>[e.capture_id,e]));
for(const [name,r] of [['missing',missing],['corrupt',corrupt],['truncated',trunc],['zero-length',zero]]){
  const e=byId[r[0]];
  const g=await (await fetch(base+'/v1/captures/'+r[0])).json();L.rec('GET '+name,'capture',200,g);
  check('BQ-'+name,`${name} buffer.wav: red, event delivered, reason BUFFER_UNREADABLE`,e&&e.payload.level==='red'&&e.payload.reasons.includes('BUFFER_UNREADABLE')&&g.level==='red'&&g.needs_review===true,{ev:e&&e.payload,g:g.state+g.level});
  console.log('  ',name,'->',e&&e.payload.reasons.join(','),'| state',g.state,'| clip_path',e&&e.payload.clip_path);
}
for(const g of good){const e=byId[g[0]];check('BQ-good-'+g[0].slice(-4),'intact capture behind the bad ones delivered normally (red stub, ANALYZER_UNAVAILABLE)',e&&e.payload.level==='red'&&e.payload.reasons.includes('ANALYZER_UNAVAILABLE')&&!e.payload.reasons.includes('BUFFER_UNREADABLE')&&fs.existsSync(e.payload.clip_path),e&&e.payload);}
// event for every persisted capture, one each
check('BQ3','one capture.insert per capture, all rows delivering',sql("select count(*) from events where type='capture.insert'")===String(rows.length)&&sql("select count(*) from captures where state='delivering'")===String(rows.length),sql("select state,count(*) from captures group by 1"));
// acks of the unreadable ones as inserted? device would still insert nothing: what does the clip path of an unreadable one point at
// status truthfulness
const s=await (await fetch(base+'/v1/status')).json();L.rec('status bq','status',200,s);
check('BQ4','/status needs_review.red counts every capture incl. unreadable ones',s.needs_review.red===rows.length,s);
check('BQ5','last_errors records the unreadable buffers',s.last_errors.some(e=>/BUFFER/.test(e.code)),s.last_errors.map(e=>e.code));
console.log('last_errors',s.last_errors.map(e=>e.code+':'+e.message));
// ack them failed / inboxed -> remain counted
for(const e of poll.events){await cl.ack(e.seq,{instance:dev,status:'inboxed'});}
const s2=await (await fetch(base+'/v1/status')).json();check('BQ6','after Inbox ack, reds still counted until reviewed',s2.needs_review.red===rows.length,s2.needs_review);
// new capture after the bad ones works
const c=await L.makeCapture({secs:2});const r=await L.post(base,c,'after bad');await L.sleep(800);const p2=await cl.poll({role:'inserter',instance:dev,after:0,timeout:3});L.rec('poll after bad','events-poll',200,p2);
check('BQ7','new capture after the bad ones flows to the device',r.status===202&&p2.events.some(e=>e.capture_id===c.id),p2);
// ready after
const rd=await fetch(base+'/v1/ready');const rb=await rd.json();L.rec('ready bq','ready',rd.status,rb);console.log('ready',rd.status,JSON.stringify(rb).slice(0,300));
fs.writeFileSync('checks3.json',JSON.stringify(checks,null,1));L.saveLog('log3.jsonl');
p.kill('SIGTERM');await p.exited;fs.writeFileSync('svc3.log',p.out);
console.log('FAILS',checks.filter(c=>!c.ok).map(c=>c.id));
