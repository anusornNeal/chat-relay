import test from "node:test";
import assert from "node:assert/strict";
import {createMonitorActivity,observedTerminalResult} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";

const principal={accountId:"owner",agentId:"agent",scopes:["read","write","terminal"]};
const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
test("per-call edits and redacted output are available without sessions, store reads or cloud requests",async()=>{
  let clock=Date.parse("2026-12-01T10:00:00Z");
  const monitor=createMonitorActivity({now:()=>new Date(clock)});
  function record(requestId,action,activityDetails,operation="Execute command"){
    monitor.accept("tool:start",{requestId,action,project:"sample",operation});
    monitor.accept("tool:end",{requestId,ok:true,activityDetails});
  }
  const file={fileId:"0",path:"src/Main.kt",kind:"modified",outcome:"completed",pair:{before:"val x = 1\n",after:"val x = 2\n"}};
  record("edit-a","fs.editMany",{files:[file],omitted:0},"Edit Main.kt");
  record("edit-b","fs.editMany",{files:[{...file,path:"other.kt"}],omitted:0},"Edit other.kt");
  record("out-a","terminal.exec",{files:[],terminal:observedTerminalResult("terminal.exec",{exitCode:0,stdout:"test output\npassword=fixture-secret"})},"Run unit tests");
  record("out-b","full.job.read",{files:[],terminal:observedTerminalResult("full.job.read",{job:{state:"exited",exitCode:9},chunks:[{text:"job failed"}]})},"Read job output");
  const buildService=(allowTerminal)=>createDesktopService({principal,allowTerminal,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),
    authorizePrincipal:async()=>{throw Error("cloud not needed");},dispatch:async()=>{throw Error("session dispatch not needed");}});
  const service=buildService(true),command=(action,input)=>service.command({action,input});
  const snapshot=await service.snapshot({consumerId:"gui",cursor,input:{}});
  assert.deepEqual(snapshot.sessions,[]);
  assert.equal(snapshot.monitor.activity[2].hasOutput,true);
  assert.equal(snapshot.monitor.activity[3].exitCode,9);
  assert.equal(snapshot.monitor.activity[3].ok,false);
  assert.ok(!JSON.stringify(snapshot).includes("test output"));
  const detail=await command("activity.detail",{activityId:"monitor-1"});
  assert.equal(detail.files[0].path,"src/Main.kt");
  const diff=await command("activity.diff",{activityId:"monitor-1",fileId:"0"});
  assert.equal(diff.state,"ready");assert.match(diff.text,/\+val x = 2/);
  const output=await command("activity.detail",{activityId:"monitor-3"});
  assert.equal(output.available,true);assert.equal(output.terminal.exitCode,0);
  assert.match(output.terminal.text,/test output/);assert.ok(!output.terminal.text.includes("fixture-secret"));
  assert.match((await command("activity.detail",{activityId:"monitor-4"})).terminal.text,/job failed/);
  assert.ok(!Object.hasOwn(await buildService(false).command({action:"activity.detail",input:{activityId:"monitor-3"}}),"terminal"));
  clock+=16*60*1000;
  assert.equal((await command("activity.detail",{activityId:"monitor-3"})).available,false);
  assert.equal((await command("activity.diff",{activityId:"monitor-1",fileId:"0"})).state,"unavailable");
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
