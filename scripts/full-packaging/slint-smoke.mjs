import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";
const exec=promisify(execFile);
const binary=path.resolve(process.argv[2]??"");
const out=path.resolve(process.argv[3]??".workspace/native-slint-qa");
const preview=process.argv.includes("--preview");
await fs.mkdir(out,{recursive:true});
const temporary=await fs.mkdtemp(path.join(os.tmpdir(),"relay-slint-"));
const epoch=randomUUID(),title="แก้ไขข้อผิดพลาด น้ำผึ้ง กุ้ง ก๋วยเตี๋ยว",id="thai-fixture";
const report={renderer:"slint-skia-software",checks:{},memory:{},snapshots:0,commands:[],scope:"Actual native Windows GUI and authenticated local fixture; not production agent."};
let endpoint,child,closed=false,denied=false,selected=null,liveUpdate=false;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const driver=fileURLToPath(new URL("./slint-driver.ps1",import.meta.url));
const snapshot=async({input,cursor})=>{
  report.snapshots++;selected=input?.selectedId??null;
  const session={taskSessionId:id,title,project:"buddy-android",status:"active"};
  const detail={...session,workspace:{mode:"isolated",state:"ready",label:"feat/native-test"},job:{jobId:"job1",state:"running"},jobs:[{jobId:"job1",state:"running"},{jobId:"job2",state:"exited",exitCode:0}],activity:[{requestId:"r1",at:"2026-12-01T08:00:00+07:00",time:"08:00",action:"fs.read",path:"ภาษาไทย/ไฟล์.kt",ok:true},{requestId:"r2",action:"test.run",path:"Unit tests",ok:false}],evidence:[{evidenceId:"e1",checkId:"Thai typography",kind:"test",outcome:"pass",observedAt:"2026-12-01"}],summary:"ตรวจสอบสระและวรรณยุกต์"};
  const available=!denied;
  return {apiVersion:1,ownerEpoch:epoch,scopeId:"native-fixture",cursor,sessionAccess:available?"available":"unavailable",sessions:available?[session,{taskSessionId:"other",title:"Fix Windows job exit handling",project:"chat-relay",status:"running"}]:[],detail:available&&selected===id?detail:null,selectedUnavailable:false,monitor:{connection:"connected",calls:264,active:0,uptimeSeconds:8040,errors:liveUpdate?7:0,activity:[...(liveUpdate?[{requestId:"a2",action:"fs.read",operation:"Live refresh fixture",project:"chat-relay",ok:true}]:[]),{requestId:"edit-1",action:"fs.editMany",operation:"Edit 2 files",project:"chat-relay",time:"15:30:55",durationMs:417,status:"done",ok:true,hasDetails:true},{requestId:"a1",action:"fs.read",project:"chat-relay",time:"15:30:41",durationMs:40,ok:true}],agentName:"Native test",version:"local"},commands:Object.fromEntries(["job.output","changes.list","changes.diff","agent.quit","activity.detail","activity.diff"].map(action=>[action,{available:action==="agent.quit"||available}]))};
};
async function drive(operation="inspect",name="",image=""){
  if(operation==="capture"&&process.argv.includes("--no-capture"))return;
  const args=["-NoProfile","-NonInteractive","-File",driver,"-GuiPid",String(child.pid),"-Operation",operation];
  if(name)args.push("-Name",name);if(image)args.push("-ImagePath",image);
  const r=await exec("powershell.exe",args,{encoding:"buffer",windowsHide:true,timeout:15000,maxBuffer:512*1024});
  // Explicit UTF-8 PowerShell output is set inside the driver.
  return JSON.parse(r.stdout.toString("utf8").replace(/^\uFEFF/,"").trim());
}
async function until(fn,label,ms=15000){const end=Date.now()+ms;let last;while(Date.now()<end){if(closed)throw Error("GUI exited: "+label);try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await delay(150);}throw Error(label+" timed out "+(last??""));}
const has=(v,name)=>v.elements?.some(e=>e.name===name);
const publish=()=>endpoint.publish({type:"job.changed",requestId:randomUUID(),at:new Date().toISOString(),ok:true});
try{
 endpoint=await createPresentationEndpoint({ownerEpoch:epoch,directory:temporary,snapshot,command:async({action,input})=>{
   report.commands.push({action,input});
   if(action==="agent.quit"){assert.equal(input.confirmed,true);return {acknowledged:true};}
   if(denied)throw Error("full_presentation_permission_denied");
   if(action==="activity.detail"){assert.equal(input.activityId,"edit-1");return {activityId:"edit-1",available:true,files:[{fileId:"0",path:"src/a.kt",kind:"modified",outcome:"completed",diffAvailable:true,additions:1,deletions:1},{fileId:"1",path:"src/b.kt",kind:"modified",outcome:"completed",diffAvailable:true,additions:1,deletions:1}]};}
   if(action==="activity.diff"){assert.equal(input.activityId,"edit-1");return {activityId:"edit-1",fileId:input.fileId,state:"ready",text:"@@ -1 +1 @@\n-old\n+new "+input.fileId};}
   assert.equal(input.taskSessionId,id);
   if(action==="changes.list")return {taskSessionId:id,state:"ready",files:[{path:"src/ภาษาไทย.kt",status:"modified",additions:2,deletions:1}]};
   if(action==="changes.diff")return {taskSessionId:id,relativePath:input.relativePath,state:"ready",text:"@@ -1 +1,2 @@\n-เก่า\n+ใหม่ น้ำผึ้ง\n+ก๋วยเตี๋ยว"};
   if(action==="job.output")return {text:"ทดสอบสำเร็จ กุ้ง น้ำ ผึ้ง\n",nextSeq:1,outputAvailable:true,hasMore:false,truncated:false};
   throw Error("full_invalid_presentation_input");
 }});
 child=spawn(binary,[],{stdio:"ignore",windowsHide:false,env:{...process.env,RELAY_FULL_PRESENTATION_ENDPOINT:endpoint.bootstrap.endpoint,RELAY_FULL_PRESENTATION_TOKEN:endpoint.bootstrap.token,RELAY_FULL_PRESENTATION_EPOCH:epoch}});
 child.once("exit",()=>closed=true);child.once("error",()=>closed=true);
 await until(()=>report.snapshots>0,"authenticated snapshot");
 const sessionLabel="buddy-android · "+title;
 const initial=await until(async()=>{const v=await drive();return has(v,sessionLabel)?v:null},"Thai UI automation title");
 report.checks.nativeWindow=true;report.checks.thaiTitle=true;report.memory.open=initial.privateBytes;
 assert.ok(!initial.elements.some(e=>e.kind==="ControlType.Edit"),"Overview has no search inputs");
 report.checks.noOverviewSearch=true;
 assert.ok(initial.elements.some(e=>e.name?.replace(/\s+/g," ")==="264 calls · Up 2h 14m"),"call count and agent uptime belong in the activity heading");
 assert.ok(has(initial,"Issues"),"no zero error count when there are no errors");
 assert.ok(!["Calls","Active","Errors"].some(label=>has(initial,label)),"no standalone metrics strip");
 report.checks.compactActivityHeader=true;
 await drive("capture","",path.join(out,"thai-initial.png"));
 if(preview){console.log(JSON.stringify({preview:true,pid:child.pid,out}));await new Promise(resolve=>child.once("exit",resolve));}
 else{
   await drive("click","Edit 2 files");
   await until(async()=>has(await drive(),"a.kt"),"recorded files");
   await drive("click","a.kt");
   await until(()=>report.commands.some(c=>c.action==="activity.diff"&&c.input.fileId==="0"),"first call diff");
   const drawer=await until(async()=>{const v=await drive();return has(v,"Close")?v:null;},"split changes pane");
   const initialSession=initial.elements.find(e=>e.name===sessionLabel),drawerSession=drawer.elements.find(e=>e.name===sessionLabel);
   const visibleBounds=(element,label)=>{
     assert.ok(element&&[element.x,element.y,element.width,element.height].every(Number.isFinite)&&element.width>0&&element.height>0,label+" must be visible");
     return [element.x,element.y,element.width,element.height];
   };
   assert.deepEqual(visibleBounds(drawerSession,"Drawer sidebar"),visibleBounds(initialSession,"Initial sidebar"),"opening the drawer must not move navigation");
   const activityOrigin=v=>visibleBounds(v.elements.find(e=>e.name==="Activity"),"Activity heading").slice(0,2);
   assert.deepEqual(activityOrigin(drawer),activityOrigin(initial),"Activity heading must keep its position");
   report.checks.drawerPreservesNavigation=true;
   await drive("capture","",path.join(out,"split-first.png"));
   await drive("click","Edit 2 files");
   await until(async()=>has(await drive(),"b.kt"),"editor retains changed files after collapse");
   await drive("click","b.kt");
   await until(()=>report.commands.some(c=>c.action==="activity.diff"&&c.input.fileId==="1"),"second call diff");
   liveUpdate=true;publish();
   await until(async()=>{const v=await drive();return has(v,"Live refresh fixture")&&has(v,"Close")&&has(v,"b.kt");},"live activity and diff coexist");
   assert.equal(report.commands.filter(c=>c.action==="activity.diff").length,2,"refresh must not reload selected diff");
   await until(async()=>has(await drive(),"Issues · 7"),"nonzero error count in filter");
   await drive("capture","",path.join(out,"split-live.png"));
   await drive("click","Close");
   await until(async()=>{const v=await drive();return !has(v,"Close")&&has(v,"Live refresh fixture");},"close editor preserves overview");
   report.checks.splitCallDiff=true;
   report.checks.splitLiveUpdate=true;
   await drive("click",sessionLabel);await until(()=>selected===id,"selected session");
   await until(async()=>has(await drive(),"Changes"),"tabs ready");
   await drive("click","Changes");await until(()=>report.commands.some(c=>c.action==="changes.list"),"changes list");
   await until(async()=>has(await drive(),"src/ภาษาไทย.kt"),"diff file");
   await drive("click","src/ภาษาไทย.kt");await until(()=>report.commands.some(c=>c.action==="changes.diff"),"diff read");
   await drive("capture","",path.join(out,"thai-changes.png"));report.checks.changes=true;
   await drive("click","Output");await until(()=>report.commands.some(c=>c.action==="job.output"),"output read");
   await drive("capture","",path.join(out,"thai-output.png"));report.checks.output=true;
   await drive("click","Evidence");await until(async()=>has(await drive(),"Thai typography"),"evidence");report.checks.evidence=true;
   await drive("close");await until(async()=>!(await drive()).visible,"close to tray");
   const hiddenCount=report.snapshots;publish();await delay(900);assert.equal(report.snapshots,hiddenCount,"hidden view must not read");
   const hidden=await drive();report.memory.hidden=hidden.privateBytes;report.checks.noHiddenPolling=true;
   endpoint.publish({type:"activity.progress",requestId:randomUUID(),at:new Date().toISOString(),action:"presentation.open"});
   await until(async()=>has(await drive(),sessionLabel),"reopen via event");report.checks.reopen=true;
   denied=true;publish();await until(async()=>{const v=await drive();return has(v,"Access unavailable")&&!has(v,sessionLabel)},"authorization denial clears visible title");
   report.checks.deniedClears=true;
   await drive("click","More");await until(async()=>has(await drive(),"Quit"),"overflow menu");await drive("click","Quit");await until(async()=>has(await drive(),"Quit agent"),"quit confirmation");
   await drive("click","Quit agent");const untilExit=Date.now()+10000;while(!closed&&Date.now()<untilExit)await delay(100);
   assert.equal(closed,true);assert.ok(report.commands.some(c=>c.action==="agent.quit"));report.checks.confirmedQuit=true;
 }
 report.ok=true;
}catch(e){report.ok=false;report.error=String(e.stack??e);process.exitCode=1;}
finally{if(child&&!closed){child.kill();await delay(500);}await endpoint?.close();await fs.rm(temporary,{recursive:true,force:true});await fs.writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
