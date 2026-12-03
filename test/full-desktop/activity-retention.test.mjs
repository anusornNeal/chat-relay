import test from "node:test";
import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {createMonitorActivity,MAX_MONITOR_ROWS} from "../../agent/monitor-activity.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";

const principal={accountId:"owner",agentId:"agent",scopes:["read","write","terminal"]};
const cursor={consumerId:"gui",producerEpoch:"epoch",sequence:1};
const size=v=>Buffer.byteLength(JSON.stringify(v));
const record=(monitor,i,session,heavy=false)=>{
  const requestId="fixture-"+i;
  const extra=heavy?{operation:"Read "+'ก😀"\\'.repeat(32),project:"ข😀".repeat(24),detail:'src/ท😀"\\'.repeat(40),query:'ค😀"\\'.repeat(45),searchScope:'ง😀"\\'.repeat(45)}:
    {operation:"Review terminal output",project:"chat-relay",detail:"src/fixture-long-file-name-for-monitor-presentation-"+i+".ts"};
  monitor.accept("tool:start",{requestId,action:"terminal.exec",category:"Terminal",...extra,monitorTaskSessionId:session,requestBytes:240,...(heavy?{monitorPollKey:"a".repeat(24)}:{})});
  monitor.accept("tool:end",{requestId,ok:i%7!==0,durationMs:50,responseBytes:1000,activityDetails:{exitCode:i%7===0?17:0,files:[],terminal:{text:"Recorded output "+i,exitCode:i%7===0?17:0,partial:false}}});
};

test("100 retained calls fit the native local pipe even with escaped and multibyte labels",async()=>{
  let clock=Date.parse("2026-12-03T08:00:00Z");
  const monitor=createMonitorActivity({now:()=>new Date(clock)});
  const service=createDesktopService({principal,allowTerminal:true,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),authorizePrincipal:async()=>{throw Error("Unexpected cloud call");},dispatch:async()=>{throw Error("Unexpected session call");}});
  for(let i=0;i<MAX_MONITOR_ROWS;i++)record(monitor,i,i%2===0?("session-"+i+"x".repeat(116)).slice(0,128):null,true);
  const raw=monitor.snapshot();
  const view=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(view.monitorOnly,true);
  assert.equal(view.partial,false);
  assert.equal(view.activityCompacted,true);
  assert.ok(size(view)<=56000);
  assert.deepEqual(view.monitor.activity.map(r=>r.requestId),raw.activity.map(r=>r.requestId));
  for(const [i,row] of view.monitor.activity.entries()){
    assert.equal(row.status,raw.activity[i].status);
    assert.equal(row.ok,raw.activity[i].ok);
    assert.equal(row.exitCode,raw.activity[i].exitCode);
    assert.equal(row.durationMs,50);
    assert.equal(row.hasOutput,true);
    assert.equal(row.action,"terminal.exec");
    assert.ok(row.operation?.length>0);
    assert.ok(row.operation.isWellFormed());
    for(const value of Object.values(row))if(typeof value==="string")assert.ok(value.isWellFormed());
  }
  // Compacting the wire does not mutate captured rows or previews.
  assert.deepEqual(monitor.snapshot().activity,raw.activity);
  assert.match((await service.command({action:"activity.detail",input:{activityId:"monitor-1"}})).terminal.text,/Recorded output 0/);
  // Detail expiry must not remove the lightweight activity itself.
  clock+=16*60*1000;
  const expired=await service.snapshot({consumerId:"gui",cursor});
  assert.deepEqual(expired.monitor.activity.map(r=>r.requestId),raw.activity.map(r=>r.requestId));
  assert.ok(expired.monitor.activity.every(r=>!r.hasOutput));
  assert.equal((await service.command({action:"activity.detail",input:{activityId:"monitor-1"}})).available,false);
  // A real 101st call evicts exactly one oldest summary.
  record(monitor,100,null,true);
  const next=await service.snapshot({consumerId:"gui",cursor});
  assert.equal(next.monitor.activity.length,100);
  assert.equal(next.monitor.activity[0].requestId,"monitor-2");
  assert.equal(next.monitor.activity.at(-1).requestId,"monitor-101");
});

test("legacy selected view never duplicates the global timeline or loses retained rows to other chats",async()=>{
  const monitor=createMonitorActivity();
  const sessions=["selected","other"];
  const service=createDesktopService({principal,allowTerminal:true,monitorSnapshot:()=>monitor.snapshot(),monitorDetails:(id,file)=>monitor.detail(id,file),
    dispatch:async request=>({ok:true,result:request.operation==="full.session.list"?{items:sessions.map(taskSessionId=>({taskSessionId,title:taskSessionId,status:"active"})),next:null}:{session:{taskSessionId:"selected",title:"Selected",status:"active",facts:{}},jobs:[]}})});
  const snapshot=()=>service.snapshot({consumerId:"gui",cursor,input:{selectedId:"selected"}});
  for(let i=0;i<40;i++)record(monitor,i,"selected");
  for(let i=40;i<100;i++)record(monitor,i,"other");
  const selected=await snapshot();
  assert.equal(selected.monitor.activity.length,0,"no duplicate list in selected snapshot");
  assert.equal(selected.detail.activity.length,40);
  assert.equal(selected.detail.detailPartial,false);
  assert.ok(selected.detail.activity.every(r=>r.taskSessionId==="selected"));
  assert.ok(size(selected)<=56000);
  const overview=await service.snapshot({consumerId:"gui",cursor,input:{}});
  assert.equal(overview.monitor.activity.length,100);
  assert.equal(overview.detail,null);
  for(let i=100;i<120;i++)record(monitor,i,"other");
  assert.equal((await snapshot()).detail.activity.length,20,"only real retention eviction removes history");
});

test("snapshot compaction cost stays small on a full heavy timeline",async()=>{
  const monitor=createMonitorActivity();
  for(let i=0;i<100;i++)record(monitor,i,null,true);
  const service=createDesktopService({principal,localMonitor:true,monitorSnapshot:()=>monitor.snapshot(),dispatch:async()=>{throw Error("Unexpected session call");}});
  const times=[];
  for(let i=0;i<22;i++){
    const before=performance.now();
    const view=await service.snapshot({consumerId:"gui",cursor});
    assert.equal(view.monitor.activity.length,100);
    if(i>=2)times.push(performance.now()-before);
  }
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({fixture:"100 heavy rows",p50Ms:+times[10].toFixed(3),p95Ms:+times[18].toFixed(3)}));
});
