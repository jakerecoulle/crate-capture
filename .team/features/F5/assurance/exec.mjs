import fs from "node:fs";
import { FakeLive, loadLom } from "/tmp/scratch/scratchpad/f5merge/device/test/lom/fake_lom.mjs";
let cases=[...JSON.parse(fs.readFileSync("warp_cases.json")),...JSON.parse(fs.readFileSync("warp_cases_pos.json"))];
let ok=0,bad=0,examples=[];
cases.forEach((c,i)=>{
  const p=`/lib/c${i}/clip.wav`;
  const fake=new FakeLive({files:{[p]:{lengthSec:c.L}}});
  const lom=loadLom(fake);
  const rgb={green:0x3dc300,yellow:0xffe600,red:0xff3636}[c.level];
  const ops=[["find_clip_by_path",p],["create_audio_track"],["set_track_name","$track","T"],["create_audio_clip","$track",0,p],["set_warping","$clip",1],["remove_existing_warp_markers","$clip"]];
  for(const m of c.markers) ops.push(["add_warp_marker","$clip",m.beat_time,m.sample_time]);
  ops.push(["set_clip_color","$clip",rgb],["set_clip_name","$clip",c.name],["readback",{level:c.level}]);
  lom.send("exec",JSON.stringify({id:"x",mode:"insert",ops}));
  const r=lom.results[0];
  const good=r&&!r.error&&r.ok!==false&&(r.failed===undefined||r.failed.length===0);
  if(good) ok++; else {bad++; if(examples.length<3) examples.push({c,r});}
});
console.log({total:cases.length,ok,bad}); if(examples.length) console.log(JSON.stringify(examples[0]).slice(0,1500));
