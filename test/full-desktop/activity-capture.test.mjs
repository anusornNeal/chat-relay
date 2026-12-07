import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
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
test("large source edits retain compact historical hunks without retaining whole files",async t=>{
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-large-edit-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const files=new FileManager(root),target=path.join(root,"large.kt");
  const before=Array.from({length:2400},(_,i)=>"val field"+i+" = "+i+" // existing source text\r\n").join("");
  await fs.writeFile(target,before);
  const single={action:"fs.edit",path:target,oldText:"val field1200 = 1200",newText:"val field1200 = 9999"};
  const capture= captureActivityFor(single);
  const result=await runActivityCapture(capture,()=>files.edit(single.path,single.oldText,single.newText));
  const details=finishActivityCapture(capture,single,result);
  const projected=projectActivityDetails(details).files[0];
  assert.deepEqual([projected.diffAvailable,projected.additions,projected.deletions],[true,1,1]);
  assert.ok(details.files[0].pair.diff);
  assert.ok(!("before" in details.files[0].pair));
  assert.ok(capture.bytes<2048);
  const firstDiff=historicalDiff(details.files[0].pair);
  assert.match(firstDiff.text,/-val field1200 = 1200.*\n\+val field1200 = 9999/);
  assert.match(firstDiff.text,/@@ -1198,7 \+1198,7 @@/);
  assert.ok(!firstDiff.text.includes("field2000"));
  // Multiple distant edits, insertion and deletion, with real line numbering.
  const batch={action:"fs.editMany",basePath:root,operations:[{op:"edit",path:"large.kt",edits:[
    {oldText:"val field10 = 10 // existing source text\n",newText:"val insertedA = 1\nval insertedB = 2\n"},
    {oldText:"val field2000 = 2000 // existing source text\n",newText:""}
  ]}]};
  const next=captureActivityFor(batch);
  const edited=await runActivityCapture(next,()=>files.editMany(batch.operations,root));
  assert.equal(edited.ok,true);
  const changed=finishActivityCapture(next,batch,edited),diff=historicalDiff(changed.files[0].pair);
  assert.deepEqual([diff.additions,diff.deletions,diff.truncated],[2,2,false]);
  assert.match(diff.text,/@@ -8,7 \+8,8 @@/);
  assert.match(diff.text,/@@ -1998,7 \+1999,6 @@/);
  assert.match(diff.text,/-val field2000 = 2000/);
  assert.ok(!diff.text.includes("field1200"));
  assert.ok(next.bytes<4096);
  const monitor=createMonitorActivity();
  monitor.accept("tool:start",{requestId:"large",action:"fs.editMany",operation:"Edit large.kt"});
  monitor.accept("tool:end",{requestId:"large",ok:true,activityDetails:changed});
  await fs.writeFile(target,"later unrelated change\n");
  assert.deepEqual(monitor.detail("monitor-1","0"),{activityId:"monitor-1",fileId:"0",...diff});
  assert.equal(monitor.detail("monitor-1").files[0].diffAvailable,true);
  assert.equal(monitor.snapshot().activity[0].additions,2);
  assert.ok(!JSON.stringify(monitor.snapshot()).includes("insertedA"));
});
test("large diff fallback respects privacy and rewrite limits",()=>{
  const capture=createActivityCapture(),prefix=Array.from({length:600},(_,i)=>"const field"+i+" = "+i+";\n").join("");
  runActivityCapture(capture,()=>{
    recordActivityEdit(0,"safe.kt",prefix+"password = 'hidden'\nold\n",prefix+"password = 'hidden'\nnew\n","modified","safe.kt");
    recordActivityEdit(1,"rewrite.kt",prefix,prefix.replaceAll("field","other"),"modified","rewrite.kt");
    recordActivityEdit(2,"noop.kt",prefix,prefix,"modified","noop.kt");
  });
  assert.equal(capture.files.get(0).pair,null);
  assert.equal(capture.files.get(0).diffReason,"Protected content");
  assert.equal(capture.files.get(1).pair,null);
  assert.equal(capture.files.get(1).diffReason,"Change exceeds capture limit");
  assert.deepEqual(historicalDiff(capture.files.get(2).pair),{state:"ready",additions:0,deletions:0,text:"No textual changes",truncated:false});
  assert.ok(capture.bytes<2048);
});
test("compact hunks reconstruct sparse edits even with repeated lines",()=>{
  let seed=7123;
  const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  const prefix=Array.from({length:450},(_,i)=>"prefix"+i+"\n").join(""),suffix="end of file\n";
  for(let trial=0;trial<80;trial++){
    const old=Array.from({length:30},()=>String(random(7))+"\n"),updated=old.slice();
    for(let k=0;k<6;k++)updated.splice(random(updated.length+1),random(3),String(random(7))+"\n");
    const before=prefix+old.join("")+suffix,after=prefix+updated.join("")+suffix;
    const capture=createActivityCapture();
    runActivityCapture(capture,()=>recordActivityEdit(0,"large.kt",before,after,"modified","large.kt"));
    const diff=historicalDiff(capture.files.get(0).pair),expected=historicalDiff({before:old.join(""),after:updated.join("")});
    assert.deepEqual([diff.state,diff.additions,diff.deletions,diff.truncated],["ready",expected.additions,expected.deletions,false]);
    if(!diff.additions&&!diff.deletions){assert.equal(before,after);continue;}
    const input=before.trimEnd().split("\n"),out=[];
    let i=0;
    for(const line of diff.text.split("\n")){
      if(line.startsWith("@@")){
        const m=line.match(/^@@ -(\d+),(\d+) \+/);
        const start=Number(m[1])-(Number(m[2])?1:0);
        assert.ok(start>=i);
        out.push(...input.slice(i,start));i=start;
      }else if(line.startsWith(" ")){assert.equal(input[i++],line.slice(1));out.push(line.slice(1));}
      else if(line.startsWith("-"))assert.equal(input[i++],line.slice(1));
      else if(line.startsWith("+"))out.push(line.slice(1));
    }
    out.push(...input.slice(i));
    assert.equal(out.join("\n")+"\n",after);
  }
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
test("local monitor snapshots and historical diff stay offline; live workspace and remote output require current grants",async()=>{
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
   // A local capture does not imply authority to inspect a live workspace.
 }
 assert.equal(authCalls,0);assert.equal(dispatchCalls,0);
 await assert.rejects(service.command({action:"changes.list",input:{taskSessionId:"s"}}),/offline/);
 await assert.rejects(service.command({action:"changes.diff",input:{taskSessionId:"s",relativePath:"a.kt"}}),/offline/);
 await assert.rejects(service.command({action:"job.output",input:{taskSessionId:"s",jobId:"j",afterSeq:0}}),/offline/);
 assert.equal(authCalls,3);
 const view=await service.snapshot({cursor,consumerId:"gui"});
 assert.equal(view.monitor.activity.length,1);
 assert.equal(authCalls,3);
 await assert.rejects(service.command({action:"activity.diff",input:{activityId:"monitor-1",fileId:"../secret"}}),/full_invalid_presentation_input/);
});
test("reserved recorded change identifiers cannot reach a live workspace provider",async()=>{
 const principal={accountId:"owner",agentId:"agent",scopes:["read"]};
 let reads=0;
 const service=createDesktopService({principal,localMonitor:true,authorizePrincipal:async()=>principal,dispatch:async()=>({ok:true}),readChanges:async()=>{reads++;return {taskSessionId:"s",state:"ready",files:[]};}});
 await assert.rejects(service.command({action:"changes.diff",input:{taskSessionId:"s",relativePath:"recorded:fixture"}}),/full_presentation_permission_denied/);
 assert.equal(reads,0);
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
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-write-diff-")));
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
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-write-boundary-")));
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
