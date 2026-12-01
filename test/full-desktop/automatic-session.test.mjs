import test from "node:test";
import assert from "node:assert/strict";
import {automaticSessionContext,validAutomaticSessionContext} from "../../packages/full-contracts/auto-session.mjs";
import {createAutomaticSessionBinding} from "../../agent/auto-session-binding.mjs";
import {createMonitorActivity} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
const a={accountId:"owner",activityId:"act_"+"a".repeat(20)};
const b={...a,activityId:"act_"+"b".repeat(20)};
test("automatic session metadata requires reliable conversation attribution and an existing read/write grant",()=>{
  const full={...a,reliableIdentity:true,scopes:["read","write"],action:"fs.read"};
  assert.deepEqual(automaticSessionContext(full),a);
  assert.deepEqual(automaticSessionContext({...full,scopes:["*"]}),a);
  for(const change of [{reliableIdentity:false},{activityId:undefined},{scopes:["read"]},{scopes:["write"]},{action:"full.invoke"},{action:"agent.config"},{accountId:"../other"}])
    assert.equal(automaticSessionContext({...full,...change}),undefined);
  assert.equal(validAutomaticSessionContext({...a,principal:"other"}),false);
});
test("automatic session binding coalesces first calls, scopes by account, and never binds unauthorized or failed results",async()=>{
  let calls=0,release;
  const dispatch=async invocation=>{
    calls++;
    if(calls===1)await new Promise(r=>release=r);
    const {accountId,agentId}=invocation.principal;
    assert.equal(invocation.operation,"full.session.ensure");
    assert.equal(invocation.input.intent,"create");
    assert.ok(!("repoPath" in invocation.input));
    return {ok:true,result:{acknowledged:true,session:{accountId,agentId,taskSessionId:"task-"+calls}}};
  };
  const service=createAutomaticSessionBinding({agentId:"agent",dispatch});
  const x=service.resolve(a),y=service.resolve(a);
  await Promise.resolve();
  assert.equal(calls,1);release();
  assert.deepEqual(await Promise.all([x,y]),["task-1","task-1"]);
  assert.equal(await service.resolve(a),"task-1");
  assert.equal(await service.resolve(b),"task-2");
  assert.equal(await service.resolve({...a,accountId:"other"}),"task-3");
  assert.equal(calls,3);
  service.forget("other","task-1");
  assert.equal(await service.resolve(a),"task-1");
  service.forget("owner","task-1");
  assert.equal(await service.resolve(a),"task-4");
  assert.equal(await service.resolve({accountId:"owner",activityId:"transport"}),null);
  const invalid=createAutomaticSessionBinding({agentId:"agent",dispatch:async()=>({ok:true,result:{acknowledged:true,session:{accountId:"other",agentId:"agent",taskSessionId:"foreign"}}})});
  assert.equal(await invalid.resolve(a),null);
  const offline=createAutomaticSessionBinding({agentId:"agent",dispatch:()=>{throw Error("must not dispatch")},available:()=>false});
  assert.equal(await offline.resolve(a),null);
});
test("monitor groups legacy activity by bound session, without leaking another session's rows",async()=>{
  const monitor=createMonitorActivity();
  for(const [requestId,project] of [["a","same-project"],["b","same-project"],["c","same-project"]]){
    monitor.accept("tool:start",{requestId,action:"fs.read",operation:"Read file",project});
    monitor.accept("tool:end",{requestId,ok:true});
  }
  assert.equal(monitor.bindSession("a","task-a"),true);
  assert.equal(monitor.bindSession("b","task-b"),true);
  assert.equal(monitor.bindSession("a","task-b"),false);
  assert.equal(monitor.bindSession("missing","task-b"),false);
  const sessions=[{taskSessionId:"task-a",title:"Chat a",status:"active",revision:1},{taskSessionId:"task-b",title:"Chat b",status:"active",revision:1}];
  const service=createDesktopService({principal:{accountId:"owner",agentId:"agent",scopes:["read","write"]},localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),dispatch:async p=>({ok:true,result:p.operation==="full.session.list"?{items:sessions,next:null}:{session:sessions.find(s=>s.taskSessionId===p.input.taskSessionId),workspace:null,jobs:[]}})});
  const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
  const view=await service.snapshot({cursor,consumerId:"gui",input:{selectedId:"task-a"}});
  assert.equal(view.sessions[0].project,"same-project");
  assert.deepEqual(view.detail.activity.map(r=>r.taskSessionId),["task-a"]);
  assert.equal(view.monitor.activity.length,3);
  assert.equal(view.detail.workspace,null);
});
