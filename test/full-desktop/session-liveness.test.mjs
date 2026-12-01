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
test("active chat survives ring eviction, becomes idle and expires without deleting its durable session",async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"relay-liveness-"));
  const store=openSessionStore({directory,ownerEpoch:"liveness"});
  t.after(()=>{try{store.close();}finally{fs.rmSync(directory,{recursive:true,force:true});}});
  const make=(key,title)=>store.ensure({principal,idempotencyKey:key,title,intent:"create"}).session.taskSessionId;
  const chat=make("auto-chat-act_"+"a".repeat(20),"Chat aaaaaaaa");
  for(let i=0;i<35;i++)make("auto-chat-act_"+i.toString(16).padStart(20,"0"),"Old chat");
  const manual=make("explicit-task","Manual task");
  let clock=Date.parse("2026-12-01T09:00:00Z");
  const monitor=createMonitorActivity({now:()=>new Date(clock)});
  const broker=createDesktopService({principal,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),
    dispatch:async p=>({ok:true,result:p.operation==="full.session.list"
      ?store.listSessions({principal,...p.input}):{session:{taskSessionId:chat,title:"Chat aaaaaaaa",status:"active",revision:1},workspace:null,jobs:[]}})});
  const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
  const view=(input={})=>broker.snapshot({consumerId:"gui",cursor,input});
  assert.deepEqual((await view()).sessions.map(s=>s.taskSessionId),[manual]);
  monitor.accept("tool:start",{requestId:"long",action:"terminal.exec",project:"relay",monitorTaskSessionId:chat});
  for(let i=0;i<110;i++){
    monitor.accept("tool:start",{requestId:"other-"+i,action:"ping"});
    monitor.accept("tool:end",{requestId:"other-"+i,ok:true});
  }
  clock+=SESSION_HIDE_MS+1;
  let current=(await view()).sessions.find(s=>s.taskSessionId===chat);
  assert.equal(current.liveStatus,"working");assert.equal(current.visibleForMs,undefined);
  assert.equal(current.project,"relay");
  assert.equal(monitor.snapshot().activity.some(r=>r.requestId==="monitor-1"),false);
  monitor.accept("tool:end",{requestId:"long",ok:true});
  current=(await view()).sessions.find(s=>s.taskSessionId===chat);
  assert.equal(current.liveStatus,"active");assert.equal(current.activeForMs,SESSION_IDLE_MS);
  assert.equal(current.visibleForMs,SESSION_HIDE_MS);
  clock+=SESSION_IDLE_MS;
  current=(await view()).sessions.find(s=>s.taskSessionId===chat);
  assert.equal(current.liveStatus,"idle");
  clock+=SESSION_HIDE_MS-SESSION_IDLE_MS;
  assert.deepEqual((await view()).sessions.map(s=>s.taskSessionId),[manual]);
  assert.equal((await view({selectedId:chat})).sessions.some(s=>s.taskSessionId===chat),true);
  assert.equal(store.listSessions({principal,monitorSessionIds:[chat]}).items.find(s=>s.taskSessionId===chat).automatic,true);
  const history=store.snapshot({principal,taskSessionId:chat,consumerId:"check"});
  assert.equal(history.session.taskSessionId,chat);
  monitor.accept("tool:start",{requestId:"resume",action:"fs.read",project:"relay"});
  monitor.accept("tool:end",{requestId:"resume",ok:true});
  assert.equal(monitor.bindSession("resume",chat),true);
  assert.equal((await view()).sessions.find(s=>s.taskSessionId===chat).liveStatus,"active");
  assert.equal(Object.hasOwn((await view()).monitor,"sessionPresence"),false);
});
test("monitor list filters are bounded and scoped; ordinary list is unchanged",()=>{
  assert.deepEqual(parseRemoteFullRequest({operation:"full.session.list",input:{monitorSessionIds:[]}}).input.monitorSessionIds,[]);
  for(const value of [["a","a"],["bad/id"],Array.from({length:129},(_,i)=>"s"+i),"a"]){
    assert.throws(()=>parseRemoteFullRequest({operation:"full.session.list",input:{monitorSessionIds:value}}));
  }
});
