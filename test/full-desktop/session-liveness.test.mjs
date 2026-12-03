import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createMonitorActivity,SESSION_IDLE_MS,SESSION_HIDE_MS} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {parseRemoteFullRequest} from "../../packages/full-contracts/remote-session.mjs";

const principal={accountId:"owner",agentId:"agent",scopes:["read","write"]};
test("bounded live monitor ignores durable session history without deleting it",async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"relay-monitor-only-"));
  const store=openSessionStore({directory,ownerEpoch:"liveness"});
  t.after(()=>{try{store.close();}finally{fs.rmSync(directory,{recursive:true,force:true});}});
  const chat=store.ensure({principal,idempotencyKey:"auto-chat-act_"+"a".repeat(20),title:"Old chat",intent:"create"}).session.taskSessionId;
  const manual=store.ensure({principal,idempotencyKey:"explicit-task",title:"Manual task",intent:"create"}).session.taskSessionId;
  let clock=Date.parse("2026-12-01T09:00:00Z");
  const monitor=createMonitorActivity({now:()=>new Date(clock)});
  const broker=createDesktopService({principal,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),dispatch:async()=>{throw Error("Unexpected session-store access");}});
  const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
  const view=(input={})=>broker.snapshot({consumerId:"gui",cursor,input});
  assert.deepEqual((await view()).sessions,[]);
  monitor.accept("tool:start",{requestId:"long",action:"terminal.exec",project:"relay"});
  for(let i=0;i<110;i++){
    monitor.accept("tool:start",{requestId:"other-"+i,action:"ping"});
    monitor.accept("tool:end",{requestId:"other-"+i,ok:true});
  }
  clock+=SESSION_HIDE_MS+1;
  const current=await view();
  assert.equal(current.monitor.active,1);
  assert.equal(current.monitor.activity.length,100);
  assert.equal(current.monitor.activity.some(r=>r.requestId==="monitor-1"),false);
  monitor.accept("tool:end",{requestId:"long",ok:true});
  assert.equal((await view()).monitor.active,0);
  assert.equal((await view({selectedId:chat})).selectedUnavailable,true);
  assert.deepEqual(store.listSessions({principal}).items.map(s=>s.taskSessionId).sort(),[chat,manual].sort());
  assert.equal(store.snapshot({principal,taskSessionId:chat,consumerId:"check"}).session.taskSessionId,chat);
});
test("monitor list filters are bounded and scoped; ordinary list is unchanged",()=>{
  assert.deepEqual(parseRemoteFullRequest({operation:"full.session.list",input:{monitorSessionIds:[]}}).input.monitorSessionIds,[]);
  for(const value of [["a","a"],["bad/id"],Array.from({length:129},(_,i)=>"s"+i),"a"]){
    assert.throws(()=>parseRemoteFullRequest({operation:"full.session.list",input:{monitorSessionIds:value}}));
  }
});
