import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {FileManager} from "../../agent/file-manager.mjs";
import {createActivityCapture,captureActivityFor,runActivityCapture,finishActivityCapture,recordActivityEdit,historicalDiff,projectActivityDetails,displayActivityPath} from "../../agent/activity-capture.mjs";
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
