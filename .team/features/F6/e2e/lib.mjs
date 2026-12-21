import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
export const W='/Users/me/Dev/crate-capture/.claude/worktrees/agent-a5f2fec63a4a3ebc0';
const X=W+'/extension/lib/';
export const wavm=await import(X+'wav.ts'); export const metam=await import(X+'meta.ts');
export const {uuidv7}=await import(X+'uuidv7.ts'); export const {classifyResponse}=await import(X+'outbox.ts');
export const {createClient}=await import('./f8/client.mjs');
export const EXT='chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef';
export const LOG=[];
export function rec(label,schema,status,body){LOG.push({label,schema,status,body});}
export function freePort(){return 47900+Math.floor(Math.random()*500);}
export function startService(root,port,extraEnv={}){
  fs.mkdirSync(root,{recursive:true});
  const env={...process.env,HOME:root,CRATE_CAPTURE_HOME:root+'/state',CRATE_CAPTURE_LIBRARY:root+'/lib',CRATE_CAPTURE_LOG_DIR:root+'/logs',CRATE_CAPTURE_PORT:String(port),...extraEnv};
  delete env.CRATE_FAULT; Object.assign(env,extraEnv);
  const p=spawn(W+'/service/.venv/bin/crate-capture',['serve'],{env,stdio:['ignore','pipe','pipe']});
  p.out='';p.stdout.on('data',d=>p.out+=d);p.stderr.on('data',d=>p.out+=d);
  p.exited=new Promise(r=>p.on('exit',(c,s)=>r({c,s})));
  return p;
}
export async function waitUp(port,ms=20000){const t=Date.now();for(;;){try{const r=await fetch(`http://127.0.0.1:${port}/v1/health`);if(r.ok)return;}catch{}if(Date.now()-t>ms)throw new Error('service did not start');await new Promise(r=>setTimeout(r,100));}}
// F3 real builders
export async function makeCapture({secs=2,rate=48000,ch=2,amp=0.5,silent=false,region,peakOverride}={}){
  const frames=Math.round(secs*rate); const chans=[];
  for(let c=0;c<ch;c++){const a=new Float32Array(frames);if(!silent)for(let i=0;i<frames;i++)a[i]=amp*Math.sin(2*Math.PI*(220+110*c)*i/rate)+0.1*amp*Math.sin(2*Math.PI*2000*i/rate);chans.push(a);}
  const wav=wavm.encodeWav(chans,rate,24); const sha=await wavm.sha256Hex(wav);
  const inF=region?.in??Math.round(rate*0.25), outF=region?.out??frames-Math.round(rate*0.25);
  const peak=peakOverride??wavm.peakOf(chans,inF,outF);
  const id=uuidv7();
  const meta=metam.buildCaptureMeta({captureId:id,capturedAt:new Date(),sha256:sha,sampleRate:rate,channels:ch,bufferStart:1000,bufferEnd:1000+frames,
    region:{inFrame:1000+inF,outFrame:1000+outF,markedWith:'hotkey',clamped:false},events:[],droppedQuanta:0,peak,tabMuted:false,markLatencyMs:42.5});
  return {id,wav,meta,sha};
}
export function form(cap){const f=new FormData();f.append('meta',JSON.stringify(cap.meta));f.append('audio',new Blob([cap.wav],{type:'audio/wav'}),'buffer.wav');return f;}
export async function post(base,cap,label,{headers={}}={}){
  const res=await fetch(base+'/v1/captures',{method:'POST',body:form(cap),headers});
  let body;try{body=await res.json();}catch{}
  rec(label,res.ok?(res.status===200?'capture-dup':'capture-accept'):'error',res.status,body);
  return {status:res.status,body,outcome:classifyResponse(res.status,body)};
}
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export function saveLog(f){fs.writeFileSync(f,LOG.map(x=>JSON.stringify(x)).join('\n'));}
