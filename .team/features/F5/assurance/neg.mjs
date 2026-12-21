import { FakeLive, loadLom } from "/tmp/scratch/scratchpad/f5merge/device/test/lom/fake_lom.mjs";
const p="/lib/x/clip.wav";const fake=new FakeLive({files:{[p]:{lengthSec:8}}});const lom=loadLom(fake);
const ops=[["find_clip_by_path",p],["create_audio_track"],["create_audio_clip","$track",0,p],["set_warping","$clip",1],["remove_existing_warp_markers","$clip"],["add_warp_marker","$clip",0,0],["add_warp_marker","$clip",1,1],["add_warp_marker","$clip",2,1],["readback",{level:"red"}]];
lom.send("exec",JSON.stringify({id:"x",mode:"insert",ops}));console.log(JSON.stringify(lom.results[0]).slice(0,300));
