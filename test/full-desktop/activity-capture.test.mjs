import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {FileManager} from "../../agent/file-manager.mjs";
import {createActivityCapture,captureActivityFor,runActivityCapture,finishActivityCapture,recordActivityEdit,historicalDiff,projectActivityDetails,displayActivityPath,describeLocalSearch} from "../../agent/activity-capture.mjs";
import {createMonitorActivity} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";

test("real edits retain exact call-specific pairs, per-file failures and creation",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-activity-"));
  try{
    const files=new FileManager(root);
    await fs.writeFile(path.join(root,"a.kt"),"before\n");
    await fs.writeFile(path.join(root,"b.kt"),"untouched\n");
    const payload={action:"fs.editMany",basePath:root,operations:[
      {op:"edit",path:"a.kt",edits:[{oldText:"before",newText:"after"}]},
      {op:"edit",path:"b.kt",edits:[{oldText:"missing",newText:"no"}]},
      {op:"create",path:"c.kt",content:"ภาษาไทย\n"},
    ]};
    const capture=captureActivityFor(payload);
    const result=await runActivityCapture(capture,()=>files.editMany(payload.operations,root));
    assert.equal(result.succeeded,2);assert.equal(result.failed,1);
    const details=finishActivityCapture(capture,payload,result);
    await fs.writeFile(path.join(root,"a.kt"),"later unrelated change\n");
    const projected=projectActivityDetails(details);
    assert.deepEqual(projected.files.map(f=>[f.path,f.kind,f.outcome,f.additions,f.deletions]),[
      ["a.kt","modified","completed",1,1],["b.kt","modified","failed",null,null],["c.kt","added","completed",1,0]
    ]);
    assert.match(historicalDiff(details.files[0].pair).text,/-before\n\+after/);
    assert.ok(!historicalDiff(details.files[0].pair).text.includes("later"));
    assert.equal(historicalDiff(details.files[1].pair).state,"unavailable");
    assert.match(historicalDiff(details.files[2].pair).text,/\+ภาษาไทย/);
    assert.ok(!JSON.stringify(projected).includes("before"));
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
test("capture is bounded, excludes credentials and does not expose raw commands",()=>{
  assert.equal(captureActivityFor({action:"ping"}),null);
  assert.equal(displayActivityPath(".env"),"");
  assert.equal(displayActivityPath("a/../b.kt"),"");
  const capture=createActivityCapture();
  const payload={action:"fs.editMany",operations:[
    {op:"edit",path:"safe.js"},{op:"edit",path:".env"},{op:"edit",path:"large.kt"},
  ]};
  runActivityCapture(capture,()=>{
    recordActivityEdit(0,"safe.js","const token = 'old';\n","password = 'secret';\n","modified","safe.js");
    recordActivityEdit(1,".env","SECRET=old","SECRET=new","modified",".env");
    recordActivityEdit(2,"large.kt","a".repeat(32768),"b".repeat(32768),"modified","large.kt");
  });
  const details=finishActivityCapture(capture,payload,{results:[{index:0,ok:true},{index:1,ok:true},{index:2,ok:true}]});
  assert.equal(details.omitted,1);assert.equal(details.files.length,2);
  assert.ok(details.files.every(f=>f.pair===null));
  const terminal=finishActivityCapture(createActivityCapture(),{action:"terminal.exec",command:"secret command"},{stdout:"private result",exitCode:1});
  assert.equal(terminal.exitCode,1);assert.ok(!JSON.stringify(terminal).includes("secret"));
});
test("read results distinguish failure, successful and omitted entries",()=>{
 const payload={action:"fs.readMany.relative",paths:["a.kt","b.kt","c.kt"]};
 const d=finishActivityCapture(createActivityCapture(),payload,{files:[{ok:true},{ok:false,error:"ENOENT"}],nextIndex:2});
 assert.deepEqual(d.files.map(f=>f.outcome),["completed","failed","unknown"]);
});
test("historical diff handles empty, newline and distant edits",()=>{
 for(const [before,after,add,del] of [["","a\n",1,0],["a\n","",0,1],["a\n","a",1,1],["a\nb\nc\n","a\nX\nc\n",1,1],["same","same",0,0]]){
   const full=historicalDiff({before,after}),stats=historicalDiff({before,after},{includeText:false});
   assert.deepEqual([full.additions,full.deletions],[add,del]);
   assert.deepEqual([stats.additions,stats.deletions],[add,del]);
 }
});
test("local monitor snapshots and historical diff never authorize through Cloudflare; remote output still does",async()=>{
 const principal={accountId:"owner",agentId:"agent",scopes:["read","terminal"]};
 let authCalls=0,dispatchCalls=0;
 const monitor=createMonitorActivity();
 monitor.accept("tool:start",{requestId:"r",action:"fs.editMany",operation:"Edit a.kt"});
 monitor.accept("tool:end",{requestId:"r",ok:true,activityDetails:{files:[{fileId:"0",path:"a.kt",kind:"modified",outcome:"completed",pair:{before:"old\n",after:"new\n"}}]}});
 const service=createDesktopService({principal,localMonitor:true,allowTerminal:true,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),authorizePrincipal:async()=>{authCalls++;throw Object.assign(Error("offline"),{code:"full_desktop_authorization_unavailable"});},dispatch:async()=>{dispatchCalls++;return {ok:true,result:{items:[],next:null}};},readChanges:async(_inv,input)=>({taskSessionId:input.taskSessionId,state:"ready",files:[]})});
 const cursor={producerEpoch:"epoch",consumerId:"gui",sequence:1};
 for(let i=0;i<4;i++){
   const view=await service.snapshot({cursor,consumerId:"gui"});
   assert.equal(view.monitor.activity[0].hasDetails,true);
   assert.equal((await service.command({action:"activity.detail",input:{activityId:"monitor-1"}})).files[0].path,"a.kt");
   assert.match((await service.command({action:"activity.diff",input:{activityId:"monitor-1",fileId:"0"}})).text,/-old\n\+new/);
   await service.command({action:"changes.list",input:{taskSessionId:"s"}});
   await service.command({action:"changes.diff",input:{taskSessionId:"s",relativePath:"a.kt"}});
 }
 assert.equal(authCalls,0);assert.equal(dispatchCalls,4);
 await assert.rejects(service.command({action:"job.output",input:{taskSessionId:"s",jobId:"j",afterSeq:0}}),/offline/);
 assert.equal(authCalls,1);
 const view=await service.snapshot({cursor,consumerId:"gui"});
 assert.equal(view.monitor.activity.length,1);
 assert.equal(authCalls,1);
 await assert.rejects(service.command({action:"activity.diff",input:{activityId:"monitor-1",fileId:"../secret"}}),/full_invalid_presentation_input/);
});
test("local search shows bounded actual pattern and avoids empty successful terminal details",()=>{
 assert.deepEqual(describeLocalSearch({action:"fs.search.start",path:"src",pattern:"refreshAuthority"}),{query:"refreshAuthority",searchScope:"src"});
 assert.equal(describeLocalSearch({action:"terminal.exec",command:"rg -n -C 3 'refreshAuthority' agent; rg -n 'monitorSnapshot' agent"}).query,"refreshAuthority · monitorSnapshot");
 assert.equal(describeLocalSearch({action:"terminal.exec",command:"rg $env:SECRET agent"}).query,"");
 const d=finishActivityCapture(createActivityCapture(),{action:"fs.search.start",path:"src",pattern:"refreshAuthority"},{totalResults:4});
 assert.equal(d.resultCount,4);assert.equal(d.query,"refreshAuthority");
 assert.equal(finishActivityCapture(createActivityCapture(),{action:"terminal.exec",command:"git status"},{exitCode:0}),null);
});
test("activity IPC requires current read authority, supports lazy diff and expires",async()=>{
 let clock=Date.now(),allowed=true;
 const monitor=createMonitorActivity({now:()=>new Date(clock)});
 monitor.accept("tool:start",{requestId:"r",action:"fs.editMany",operation:"Edit 1 file"});
 monitor.accept("tool:end",{requestId:"r",ok:true,durationMs:7,activityDetails:{files:[{fileId:"0",path:"a.kt",kind:"modified",outcome:"completed",error:"",pair:{before:"old\n",after:"new\n"}}]}});
 const principal={accountId:"owner",agentId:"agent",scopes:["read"]};
 const service=createDesktopService({principal,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),authorizePrincipal:async()=>allowed?principal:{...principal,scopes:[]},dispatch:async()=>({ok:true,result:{items:[],next:null}})});
 const cursor={producerEpoch:"epoch",consumerId:"gui",sequence:0};
 const snapshot=await service.snapshot({cursor,consumerId:"gui"});
 assert.equal(snapshot.monitor.activity[0].hasDetails,true);
 assert.ok(!JSON.stringify(snapshot).includes("old\n"));
 const details=await service.command({action:"activity.detail",input:{activityId:"monitor-1"}});
 assert.equal(details.files[0].diffAvailable,true);
 assert.ok(!JSON.stringify(details).includes("pair"));
 const diff=await service.command({action:"activity.diff",input:{activityId:"monitor-1",fileId:"0"}});
 assert.match(diff.text,/-old\n\+new/);
 await assert.rejects(service.command({action:"activity.diff",input:{activityId:"monitor-1",fileId:"../a"}}),/full_invalid_presentation_input/);
 allowed=false;await assert.rejects(service.command({action:"activity.detail",input:{activityId:"monitor-1"}}),/full_presentation_permission_denied/);
 allowed=true;clock+=16*60*1000;
 assert.equal(monitor.snapshot().activity[0].hasDetails,false);
 assert.equal(monitor.detail("monitor-1","0").state,"unavailable");
});

test("write, append, rewrite and delete produce real bounded historical diffs",async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"relay-write-diff-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const files=new FileManager(root),dir=path.join(root,".workspace");
  await fs.mkdir(dir);
  const target=path.join(dir,"script.mjs");
  const captureCall=async(payload,work)=>{
    const capture=captureActivityFor(payload);
    const result=await runActivityCapture(capture,work);
    return finishActivityCapture(capture,payload,result);
  };
  const write=(file,content,mode="rewrite")=>captureCall({action:"fs.write",path:file,content,mode},()=>files.write(file,content,mode));
  const remove=file=>captureCall({action:"fs.delete",path:file},()=>files.remove(file));
  const created=await write(target,"first\n"),appended=await write(target,"second\n","append"),
    rewritten=await write(target,"final\n"),deleted=await remove(target);
  for(const [details,kind,add,del,pattern] of [
    [created,"added",1,0,/\+first/],
    [appended,"modified",1,0,/\+second/],
    [rewritten,"modified",1,2,/-first\n-second\n\+final/],
    [deleted,"deleted",0,1,/-final/]
  ]){
    const row=projectActivityDetails(details).files[0];
    assert.deepEqual([row.path,row.kind,row.outcome,row.diffAvailable,row.additions,row.deletions],["script.mjs",kind,"completed",true,add,del]);
    assert.match(historicalDiff(details.files[0].pair).text,pattern);
  }
  await assert.rejects(fs.stat(target),{code:"ENOENT"});
  // Append is also a real creation when the target does not exist.
  assert.equal(projectActivityDetails(await write(target,"new\n","append")).files[0].kind,"added");
  const huge=path.join(root,"large.txt");
  await fs.writeFile(huge,"a".repeat(32769));
  assert.equal(projectActivityDetails(await write(huge,"small\n")).files[0].diffAvailable,false);
  const binary=path.join(root,"binary.bin");await fs.writeFile(binary,Buffer.from([0,1,2]));
  assert.equal(projectActivityDetails(await remove(binary)).files[0].diffAvailable,false);
  const sensitive=path.join(root,".env");
  const secret=await write(sensitive,"password=fixture");
  assert.equal(secret.files.length,0);assert.equal(secret.omitted,1);
  const guarded=await write(path.join(root,"safe.txt"),"password=fixture");
  assert.equal(projectActivityDetails(guarded).files[0].diffAvailable,false);
  const folder=path.join(root,"folder");await fs.mkdir(folder);await fs.writeFile(path.join(folder,"child.txt"),"content");
  const directory=await captureCall({action:"fs.delete",path:folder},()=>files.remove(folder,true));
  assert.equal(projectActivityDetails(directory).files[0].diffAvailable,false);
});
test("write does not follow links outside the authorized root",async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"relay-write-boundary-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const allowed=path.join(root,"allowed"),outside=path.join(root,"outside");
  await fs.mkdir(allowed);await fs.mkdir(outside);
  const target=path.join(outside,"secret.txt");await fs.writeFile(target,"original");
  const alias=path.join(allowed,"alias");
  // Windows junctions work without Developer Mode or symlink privilege.
  await fs.symlink(outside,alias,process.platform==="win32"?"junction":"dir");
  const files=new FileManager(allowed);
  const payload={action:"fs.write",path:path.join(alias,"secret.txt"),content:"overwrite"};
  const capture=captureActivityFor(payload);
  await assert.rejects(runActivityCapture(capture,()=>files.write(payload.path,payload.content)),/path_not_allowed/);
  assert.equal(await fs.readFile(target,"utf8"),"original");
  assert.equal(capture.files.size,0);
});
test("100-row FIFO removes historical diffs and cannot resurrect an evicted call",()=>{
  const monitor=createMonitorActivity();
  const activityDetails={files:[{fileId:"0",path:"file.kt",kind:"modified",outcome:"completed",pair:{before:"old\n",after:"new\n"}}]};
  monitor.accept("tool:start",{requestId:"late",action:"fs.write"});
  monitor.accept("tool:start",{requestId:"first",action:"fs.write"});
  monitor.accept("tool:end",{requestId:"first",ok:true,activityDetails});
  for(let i=0;i<99;i++){
    monitor.accept("tool:start",{requestId:"r"+i,action:"fs.write"});
    monitor.accept("tool:end",{requestId:"r"+i,ok:true,activityDetails});
  }
  assert.equal(monitor.snapshot().activity.length,100);
  assert.equal(monitor.detail("monitor-2","0").state,"ready");
  monitor.accept("tool:start",{requestId:"last",action:"ping"});
  monitor.accept("tool:end",{requestId:"last",ok:true});
  monitor.accept("tool:end",{requestId:"late",ok:true,activityDetails});
  assert.equal(monitor.snapshot().activity.length,100);
  assert.equal(monitor.snapshot().active,0);
  assert.equal(monitor.detail("monitor-1","0").state,"unavailable");
  assert.equal(monitor.detail("monitor-2","0").state,"unavailable");
  assert.equal(monitor.detail("monitor-3","0").state,"ready");
});
