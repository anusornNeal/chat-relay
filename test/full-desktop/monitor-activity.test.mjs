import test from "node:test";
import assert from "node:assert/strict";
import {createMonitorActivity} from "../../agent/monitor-activity.mjs";
import {describeToolActivity} from "../../agent/toolcall-context.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
import {normalizeSnapshot} from "../../apps/full-desktop/src/model.mjs";
test("one bounded live row per request, matching TUI operation/project and final state",()=>{
  const monitor=createMonitorActivity({now:()=>new Date("2026-11-30T09:00:00Z")});
  const payload={action:"fs.read",path:"C:/Users/user/Projects/sample/src/Main.kt"};
  const projection=describeToolActivity(payload,["C:/Users/user/Projects"]);
  monitor.accept("tool:start",{requestId:"a",action:payload.action,...projection,secret:"do not retain"});
  let value=monitor.snapshot();
  assert.equal(value.calls,1);assert.equal(value.active,1);assert.equal(value.activity.length,1);
  assert.equal(value.activity[0].operation,"Read Main.kt");assert.equal(value.activity[0].project,"sample");
  assert.equal(value.activity[0].icon,"📖");assert.equal(value.activity[0].status,"running");
  monitor.accept("tool:end",{requestId:"a",ok:false,durationMs:37,error:"private error"});
  monitor.accept("tool:end",{requestId:"a",ok:false,durationMs:37});
  value=monitor.snapshot();
  assert.equal(value.calls,1);assert.equal(value.errors,1);assert.equal(value.active,0);assert.equal(value.activity.length,1);
  assert.equal(value.activity[0].durationMs,37);assert.equal(value.activity[0].status,"failed");
  assert.ok(!JSON.stringify(value).includes("private error"));assert.ok(!JSON.stringify(value).includes("do not retain"));
  monitor.accept("tool:start",{requestId:"search",action:"fs.search.start",operation:'Search "private-secret" in path',category:"Filesystem"});
  monitor.accept("learn",{activity:{tool:"learn_prepare",projectKey:"sample",change:{content:"private memory"}}});
  value=monitor.snapshot();assert.equal(value.learnEvents,1);assert.ok(!JSON.stringify(value).includes("private-secret"));assert.ok(!JSON.stringify(value).includes("private memory"));
  for(let i=0;i<50;i++) {const requestId="row"+i;monitor.accept("tool:start",{requestId,action:"ping"});monitor.accept("tool:end",{requestId,ok:true,durationMs:1});}
  value=monitor.snapshot();assert.equal(value.activity.length,40);assert.equal(value.active,1);
  monitor.accept("tool:end",{requestId:"search",ok:true});assert.equal(monitor.snapshot().active,0);
});
test("presentation preserves safe activity on authority success and clears labels on denial",async()=>{
  const principal={accountId:"a",agentId:"b",scopes:["read"]},cursor={producerEpoch:"host",consumerId:"gui",sequence:1};
  let allowed=true;
  const service=createDesktopService({principal,monitorSnapshot:()=>({calls:1,activity:[{at:"2026-11-30T09:00:00Z",action:"fs.read",project:"sample",operation:"Read Main.kt",durationMs:42,status:"done",ok:true}]}),authorizePrincipal:async()=>{if(!allowed)throw Object.assign(Error("offline"),{code:"full_desktop_authorization_unavailable"});return principal;},dispatch:async()=>({ok:true,result:{items:[],next:null}})});
  const view=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(normalizeSnapshot(view).monitor.activity[0].operation,"Read Main.kt");
  allowed=false;await assert.rejects(service.authorize(),/offline/);
  const denied=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(denied.sessionAccess,"unavailable");assert.equal(denied.monitor.calls,1);assert.deepEqual(denied.monitor.activity,[]);
});
