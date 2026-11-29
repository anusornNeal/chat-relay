import test from "node:test";
import assert from "node:assert/strict";
import {createPresentationModel,normalizeSnapshot,jobLabel} from "../../apps/full-desktop/src/model.mjs";
import {fixtureSnapshot} from "../../apps/full-desktop/src/fixture.mjs";
test("explicit selection, refresh, tab and host epoch boundaries",async()=>{
  let raw=fixtureSnapshot();const m=createPresentationModel({snapshot:async()=>raw});
  assert.equal(m.events({kind:"events",cursor:raw.cursor}),true);
  await m.refresh();assert.equal(m.state.selectedId,null);
  m.select(raw.sessions[0].taskSessionId);m.setTab("Output");
  raw={...raw,cursor:{...raw.cursor,sequence:6}};await m.refresh();
  assert.equal(m.state.selectedId,raw.sessions[0].taskSessionId);assert.equal(m.state.tab,"Output");
  raw={...raw,ownerEpoch:"new",cursor:{...raw.cursor,producerEpoch:"new",sequence:0}};await m.refresh();
  assert.equal(m.state.selectedId,null);
  m.select(raw.sessions[0].taskSessionId);
  raw={...raw,cursor:{...raw.cursor,consumerId:"new-consumer"}};await m.refresh();
  assert.equal(m.state.selectedId,null);
});
test("out-of-order refresh and disconnect cannot resurrect stale state",async()=>{
  const pending=[];const m=createPresentationModel({snapshot:()=>new Promise(resolve=>pending.push(resolve))});
  const a=m.refresh(),b=m.refresh();
  const raw=fixtureSnapshot();pending[1]({...raw,cursor:{...raw.cursor,sequence:7}});await b;
  pending[0](raw);await a;assert.equal(m.state.snapshot.cursor.sequence,7);
  const c=m.refresh();m.disconnected();pending[2](raw);await c;
  assert.equal(m.state.connection,"disconnected");assert.equal(m.state.snapshot.cursor.sequence,7);
});
test("gap requests refresh only for this consumer, and errors retain stale marker",async()=>{
  let fail=false;const raw=fixtureSnapshot();const m=createPresentationModel({snapshot:async()=>{if(fail)throw Error("offline");return raw;}});
  await m.refresh();
  assert.equal(m.events({kind:"events",cursor:{...raw.cursor,consumerId:"other",sequence:6},gap:true}),false);
  assert.equal(m.events({kind:"events",cursor:{...raw.cursor,sequence:7},gap:true}),true);assert.equal(m.state.gap,true);
  fail=true;await m.refresh();assert.equal(m.state.connection,"disconnected");assert.equal(m.state.snapshot.cursor.sequence,5);
});
test("bounded projection, invalid version, no inferred job completion",()=>{
  const raw=fixtureSnapshot();raw.sessions=Array.from({length:105},(_,i)=>({taskSessionId:"s"+i,title:"title",status:"invalid"}));
  const v=normalizeSnapshot(raw);assert.equal(v.sessions.length,100);assert.equal(v.partial,true);assert.equal(v.sessions[0].status,"unknown");
  assert.throws(()=>normalizeSnapshot({...raw,apiVersion:2}));
  assert.throws(()=>normalizeSnapshot({...raw,extra:"x".repeat(70000)}));
  assert.equal(jobLabel({state:"accepted"}),"Accepted · not started");
  assert.equal(jobLabel({state:"cancel-requested"}),"Cancellation requested");
  assert.equal(jobLabel({state:"exited",exitCode:0}),"Exited · success");
  assert.equal(jobLabel({state:"exited",exitCode:null}),"Exited · outcome unknown");
});
