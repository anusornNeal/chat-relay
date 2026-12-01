import test from "node:test";
import assert from "node:assert/strict";
import {createMonitorActivity,describeFullMonitorActivity} from "../../agent/monitor-activity.mjs";
import {describeToolActivity} from "../../agent/toolcall-context.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
import {normalizeSnapshot} from "../../apps/full-desktop/src/model.mjs";
test("Learn mutation preview and commit subject are readable and bounded",()=>{
  const monitor=createMonitorActivity();
  const projection=describeToolActivity({action:"terminal.exec",command:"git add -- a.kt; git commit -m 'Fix: show activity details'",cwd:"C:/Users/user/Projects/sample"},["C:/Users/user/Projects"]);
  assert.equal(projection.operation,"Commit changes");
  assert.equal(projection.detail,"Fix: show activity details");
  monitor.accept("tool:start",{requestId:"commit",action:"terminal.exec",...projection});
  assert.equal(monitor.snapshot().activity[0].detail,"Fix: show activity details");
  monitor.accept("tool:end",{requestId:"commit",ok:true,activityDetails:{commitSubject:"Fix: actual committed subject",files:[],exitCode:0,resultCount:null}});
  assert.equal(monitor.snapshot().activity[0].detail,"Fix: actual committed subject");
  assert.equal(monitor.snapshot().activity[0].hasDetails,false);
  monitor.accept("learn",{activity:{tool:"learn_put",ok:true,change:{type:"updated",key:"native-layout",scope:"project",scopeKey:"sample",summary:"Keep session rows compact; password=fixture-sensitive"}}});
  const learn=monitor.snapshot().activity.at(-1);
  assert.equal(learn.operation,"Update Learn memory");
  assert.match(learn.detail,/Keep session rows compact/);
  assert.ok(learn.hasDetails);
  assert.equal(monitor.detail(learn.requestId).learn.change.key,"native-layout");
  assert.ok(!JSON.stringify(monitor.detail(learn.requestId)).includes("fixture-sensitive"));
  monitor.accept("learn",{activity:{tool:"learn_prepare",ok:true,change:{type:"updated",key:"native-layout",summary:"private memory"}}});
  assert.ok(!JSON.stringify(monitor.snapshot()).includes("private memory"));
  const cmd=describeToolActivity({action:"terminal.exec",command:'git commit -m "$env:MESSAGE"'},[]);
  assert.equal(cmd.detail,"");
  const echo=describeToolActivity({action:"terminal.exec",command:"echo '; git commit -m \"not a commit\"'"},[]);
  assert.equal(echo.detail,"");
});
test("one bounded live row per request, matching TUI operation/project and final state",()=>{
  const monitor=createMonitorActivity({now:()=>new Date("2026-11-30T09:00:00Z")});
  const payload={action:"fs.read",path:"C:/Users/user/Projects/sample/src/Main.kt"};
  const projection=describeToolActivity(payload,["C:/Users/user/Projects"]);
  monitor.accept("tool:start",{requestId:"a",action:payload.action,...projection,requestBytes:1240,secret:"do not retain"});
  let value=monitor.snapshot();
  assert.equal(value.calls,1);assert.equal(value.active,1);assert.equal(value.activity.length,1);
  assert.equal(value.activity[0].operation,"Read Main.kt");assert.equal(value.activity[0].project,"sample");
  assert.equal(value.activity[0].requestId,"monitor-1");
  assert.equal(value.activity[0].icon,"📖");assert.equal(value.activity[0].status,"running");
  monitor.accept("tool:end",{requestId:"a",ok:false,durationMs:37,responseBytes:4096,error:"private error"});
  monitor.accept("tool:end",{requestId:"a",ok:false,durationMs:37});
  value=monitor.snapshot();
  assert.equal(value.calls,1);assert.equal(value.errors,1);assert.equal(value.active,0);assert.equal(value.activity.length,1);
  assert.equal(value.activity[0].requestId,"monitor-1");assert.equal(value.activity[0].durationMs,37);
  assert.equal(value.activity[0].requestBytes,1240);assert.equal(value.activity[0].responseBytes,4096);assert.equal(value.activity[0].detail,"src/Main.kt");assert.equal(value.activity[0].status,"failed");
  assert.ok(!JSON.stringify(value).includes("private error"));assert.ok(!JSON.stringify(value).includes("do not retain"));
  monitor.accept("tool:start",{requestId:"search",action:"fs.search.start",operation:'Search "private-secret" in path',category:"Filesystem"});
  monitor.accept("learn",{activity:{tool:"learn_prepare",projectKey:"sample",change:{content:"private memory"}}});
  value=monitor.snapshot();assert.equal(value.learnEvents,1);assert.ok(!JSON.stringify(value).includes("private-secret"));assert.ok(!JSON.stringify(value).includes("private memory"));
  for(let i=0;i<110;i++) {const requestId="row"+i;monitor.accept("tool:start",{requestId,action:"ping"});monitor.accept("tool:end",{requestId,ok:true,durationMs:1});}
  value=monitor.snapshot();assert.equal(value.activity.length,100);assert.equal(new Set(value.activity.map(row=>row.requestId)).size,100);assert.equal(value.active,1);
  monitor.accept("tool:end",{requestId:"search",ok:true});assert.equal(monitor.snapshot().active,0);
});
test("Full activity summaries preserve file counts without request content",()=>{
  assert.equal(describeFullMonitorActivity("full.workspace.read",{relativePath:"src/ภาษาไทย.kt"}),"Read ภาษาไทย.kt");
  assert.equal(describeFullMonitorActivity("full.workspace.edit",{operations:[{relativePath:"a.kt",content:"private body"},{relativePath:"a.kt"},{relativePath:"b.kt"}]}),"Edit 2 files");
  assert.equal(describeFullMonitorActivity("full.intelligence.search",{query:"private query"}),"Search code index");
  assert.equal(describeFullMonitorActivity("full.workspace.read",null),"Read files");
  const monitor=createMonitorActivity();
  monitor.accept("tool:start",{requestId:"x",action:"full.invoke",monitorAction:"full.workspace.read",monitorOperation:"Read 3 files",requestBytes:1024});
  monitor.accept("tool:end",{requestId:"x",ok:false,responseBytes:256,error:"full_workspace_unavailable"});
  const row=monitor.snapshot().activity[0];
  assert.equal(row.operation,"Read 3 files");assert.equal(row.error,"full_workspace_unavailable");assert.equal(row.responseBytes,256);
});
test("presentation preserves safe activity on authority success and clears labels on denial",async()=>{
  const principal={accountId:"a",agentId:"b",scopes:["read"]},cursor={producerEpoch:"host",consumerId:"gui",sequence:1};
  let allowed=true;
  const service=createDesktopService({principal,monitorSnapshot:()=>({calls:1,activity:[{requestId:"monitor-1",at:"2026-11-30T09:00:00Z",action:"fs.read",project:"sample",operation:"Read Main.kt",durationMs:42,requestBytes:512,responseBytes:2048,detail:"src/Main.kt",status:"done",ok:true}]}),authorizePrincipal:async()=>{if(!allowed)throw Object.assign(Error("offline"),{code:"full_desktop_authorization_unavailable"});return principal;},dispatch:async()=>({ok:true,result:{items:[],next:null}})});
  const view=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(normalizeSnapshot(view).monitor.activity[0].operation,"Read Main.kt");
  assert.equal(view.monitor.activity[0].requestId,"monitor-1");
  assert.equal(view.monitor.activity[0].requestBytes,512);assert.equal(view.monitor.activity[0].responseBytes,2048);assert.equal(view.monitor.activity[0].detail,"src/Main.kt");
  allowed=false;await assert.rejects(service.authorize(),/offline/);
  const denied=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(denied.sessionAccess,"unavailable");assert.equal(denied.monitor.calls,1);assert.deepEqual(denied.monitor.activity,[]);
});

test("export activity names the safe file instead of a missing path placeholder",()=>{
  const monitor=createMonitorActivity();
  for(const [requestId,detail] of [["a","captures/emulator.png"],["b",""],["c",".env"]])monitor.accept("tool:start",{requestId,action:"fs.artifact",detail});
  assert.deepEqual(monitor.snapshot().activity.map(row=>row.operation),["Export emulator.png","Export file","Export file"]);
});

import {learnMonitorMetadata,normalizeLearnMonitorMetadata} from "../../packages/full-contracts/monitor-metadata.mjs";
test("Learn projection retains bounded names and scope, never memory content or receipt",()=>{
  const items=Array.from({length:12},(_,i)=>({key:"rule-"+i,scope:"global",kind:"workflow",content:"private memory content",id:"private-id"}));
  items[2].key="ghp_fake_secret";
  const projected=learnMonitorMetadata("learn_prepare",{preparedContext:{items},usageReceiptId:"private-receipt"});
  assert.equal(projected.retrieved,12);
  assert.equal(projected.items.length,7);
  assert.ok(!JSON.stringify(projected).includes("private"));
  assert.ok(!JSON.stringify(projected).includes("ghp_"));
  assert.deepEqual(learnMonitorMetadata("learn_usage_report",{evaluated:3,applied:2,verified:1}),{evaluated:3,applied:2,verified:1});
  assert.equal(normalizeLearnMonitorMetadata({evaluated:1,applied:2,verified:0}),null);
});
test("Learn rows bind only to the matching reliable conversation and expire with the FIFO",()=>{
  const monitor=createMonitorActivity();
  const a="act_"+"a".repeat(20),b="act_"+"b".repeat(20);
  for(const conversation of [a,b])monitor.accept("learn",{monitorConversationId:conversation,activity:{tool:"learn_prepare",ok:true,metadata:{retrieved:1,items:[{key:"rule",scope:"global",kind:"workflow",content:"do not retain"}]}}});
  assert.equal(monitor.bindConversation(a,"task-a"),true);
  assert.equal(monitor.bindConversation(a,"task-b"),false);
  const rows=monitor.snapshot().activity;
  assert.equal(rows[0].taskSessionId,"task-a");assert.equal(rows[1].taskSessionId,null);
  assert.equal(rows[0].operation,"Load 1 Learn memory");
  assert.ok(!JSON.stringify(rows).includes(a));
  const detail=monitor.detail(rows[0].requestId);
  assert.deepEqual(detail.learn.items,[{key:"rule",scope:"global",kind:"workflow"}]);
  for(let i=0;i<100;i++){monitor.accept("tool:start",{requestId:"e"+i,action:"ping"});monitor.accept("tool:end",{requestId:"e"+i,ok:true});}
  assert.equal(monitor.detail(rows[0].requestId).available,false);
});
test("exact inexpensive change totals and failed command outcome are projected",()=>{
  const monitor=createMonitorActivity();
  monitor.accept("tool:start",{requestId:"edit",action:"fs.write"});
  monitor.accept("tool:end",{requestId:"edit",ok:true,activityDetails:{files:[{kind:"modified",outcome:"completed",pair:{before:"old\n",after:"new\nmore\n"}}],omitted:0}});
  monitor.accept("tool:start",{requestId:"poll",action:"terminal.read",monitorPollKey:"a".repeat(24)});
  monitor.accept("tool:end",{requestId:"poll",ok:true,activityDetails:{files:[],omitted:0,exitCode:1}});
  const {activity,errors}=monitor.snapshot();
  assert.deepEqual([activity[0].additions,activity[0].deletions],[2,1]);
  assert.equal(activity[1].ok,false);assert.equal(activity[1].status,"failed");assert.equal(errors,1);
});
