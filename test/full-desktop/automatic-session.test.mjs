import test from "node:test";
import assert from "node:assert/strict";
import {validAutomaticSessionContext} from "../../packages/full-contracts/auto-session.mjs";
import {createMonitorActivity} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
test("legacy attribution is accepted only as a bounded owner hint",()=>{
  const hint={accountId:"owner",activityId:"act_"+"a".repeat(20)};
  assert.equal(validAutomaticSessionContext(hint),true);
  for(const invalid of [{...hint,accountId:"../other"},{...hint,activityId:"transport"},{...hint,extra:true},null])assert.equal(validAutomaticSessionContext(invalid),false);
});
test("normal monitor calls have no durable session dependency or conversation binding",async()=>{
  const monitor=createMonitorActivity();
  for(let i=0;i<3;i++){
    monitor.accept("tool:start",{requestId:"r"+i,action:"fs.read",operation:"Read file",project:"sample"});
    monitor.accept("tool:end",{requestId:"r"+i,ok:true});
  }
  const service=createDesktopService({principal:{accountId:"owner",agentId:"agent",scopes:["read","write"]},localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),dispatch:async()=>{throw Error("GUI must not dispatch session reads");}});
  const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
  const view=await service.snapshot({cursor,consumerId:"gui",input:{selectedId:"legacy-task"}});
  assert.equal(view.monitorOnly,true);
  assert.deepEqual(view.sessions,[]);
  assert.equal(view.detail,null);
  assert.equal(view.selectedUnavailable,true);
  assert.equal(view.monitor.activity.length,3);
  assert.ok(view.monitor.activity.every(row=>row.taskSessionId===null));
  assert.equal(Object.hasOwn(monitor.snapshot(),"sessionPresence"),false);
  assert.equal(monitor.bindConversation,undefined);
});
