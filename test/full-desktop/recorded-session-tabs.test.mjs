import test from "node:test";
import assert from "node:assert/strict";
import {createMonitorActivity,observedTerminalResult} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";

const principal={accountId:"owner",agentId:"agent",scopes:["read","write","terminal"]};
const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
test("automatic sessions expose only their own recorded edits, output and observed exits",async()=>{
  let authCalls=0,dispatchCalls=0,clock=Date.parse("2026-12-01T10:00:00Z");
  const monitor=createMonitorActivity({now:()=>new Date(clock)});
  function record(requestId,session,action,activityDetails,operation="Execute command"){
    monitor.accept("tool:start",{requestId,action,project:"sample",operation,monitorTaskSessionId:session});
    monitor.accept("tool:end",{requestId,ok:true,activityDetails});
  }
  const file={fileId:"0",path:"src/Main.kt",kind:"modified",outcome:"completed",pair:{before:"val x = 1\n",after:"val x = 2\n"}};
  record("edit-a","chat-a","fs.editMany",{files:[file],omitted:0},"Edit Main.kt");
  record("edit-b","chat-b","fs.editMany",{files:[{...file,path:"other.kt"}],omitted:0},"Edit other.kt");
  record("out-a","chat-a","terminal.exec",{files:[],terminal:observedTerminalResult("terminal.exec",{exitCode:0,stdout:"test output\npassword=fixture-secret"})},"Run unit tests");
  record("out-b","chat-b","terminal.exec",{files:[],terminal:observedTerminalResult("terminal.exec",{exitCode:9,stdout:"other private output"})},"Other command");
  const service=createDesktopService({principal,allowTerminal:true,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),
    authorizePrincipal:async()=>{authCalls++;throw Error("cloud not needed");},
    dispatch:async request=>{dispatchCalls++;const taskSessionId=request.input.taskSessionId;
      return {ok:true,result:request.operation==="full.session.list"?{items:["chat-a","chat-b"].map(id=>({taskSessionId:id,title:id,status:"active",automatic:true})),next:null}:{session:{taskSessionId,title:taskSessionId,status:"active",facts:{}},jobs:[]}};},
    readChanges:async(_inv,input)=>({taskSessionId:input.taskSessionId,state:"unavailable",reason:"This session has no ready Git workspace."})});
  const command=(action,input)=>service.command({action,input});
  const snapshot=await service.snapshot({consumerId:"gui",cursor,input:{selectedId:"chat-a"}});
  assert.equal(snapshot.detail.jobs.length,1);
  const job=snapshot.detail.jobs[0];
  assert.equal(job.label,"Run unit tests");
  assert.equal(snapshot.detail.evidence[0].exitCode,0);
  assert.equal(snapshot.detail.evidence[0].kind,"Command exit");
  assert.ok(!JSON.stringify(snapshot).includes("test output"));
  assert.ok(!JSON.stringify(snapshot).includes("other private output"));
  const before=dispatchCalls;
  const changes=await command("changes.list",{taskSessionId:"chat-a"});
  assert.equal(changes.source,"recorded");
  assert.equal(changes.files.length,1);
  assert.equal(changes.files[0].displayPath,"src/Main.kt");
  const relativePath=changes.files[0].path;
  const diff=await command("changes.diff",{taskSessionId:"chat-a",relativePath});
  assert.equal(diff.state,"ready");
  assert.match(diff.text,/\+val x = 2/);
  assert.equal((await command("changes.diff",{taskSessionId:"chat-b",relativePath})).state,"unavailable");
  const output=await command("job.output",{taskSessionId:"chat-a",jobId:job.jobId,afterSeq:0});
  assert.equal(output.source,"recorded");
  assert.match(output.text,/test output/);
  assert.ok(!output.text.includes("fixture-secret"));
  assert.equal((await command("job.output",{taskSessionId:"chat-a",jobId:job.jobId,afterSeq:1})).text,"");
  assert.equal((await command("job.output",{taskSessionId:"chat-b",jobId:job.jobId,afterSeq:0})).outputAvailable,false);
  assert.ok(!Object.hasOwn(await command("activity.detail",{activityId:job.jobId.slice("recorded-".length)}),"terminal"));
  assert.equal(dispatchCalls,before);
  assert.equal(authCalls,0);
  clock+=16*60*1000;
  assert.equal((await command("job.output",{taskSessionId:"chat-a",jobId:job.jobId,afterSeq:0})).outputAvailable,false);
  assert.equal((await command("changes.list",{taskSessionId:"chat-a"})).files.length,0);
});
test("Learn updates remain expandable with older events and terminal previews stay bounded",()=>{
  const monitor=createMonitorActivity();
  for(const type of ["created","updated"]){
    monitor.accept("learn",{activity:{tool:"learn_put",ok:true,change:{type,key:"layout",scope:"global",kind:"preference"}}});
    const row=monitor.snapshot().activity.at(-1);
    assert.ok(row.hasDetails);
    assert.equal(monitor.detail(row.requestId).learn.change.key,"layout");
  }
  const output=observedTerminalResult("terminal.read",{exitCode:0,status:"exited",chunks:[{text:"x".repeat(3000)},{text:"\nBearer fixture-secret-token"}]});
  assert.equal(output.text.length,2048);
  assert.equal(output.partial,true);
  assert.ok(!output.text.includes("fixture-secret-token"));
  assert.equal(observedTerminalResult("terminal.read",{status:"running",exitCode:0,chunks:[]}),null);
  assert.equal(observedTerminalResult("terminal.exec.compact",{exitCode:0,stdout:"",omittedChars:100}).partial,true);
  assert.equal(observedTerminalResult("fs.read",{stdout:"secret",exitCode:0}),null);
});
