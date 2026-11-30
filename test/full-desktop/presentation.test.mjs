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

test("live active sessions preserve validated workspace kind and explicit history/freshness",()=>{
  const raw=fixtureSnapshot();
  raw.sessions=[{taskSessionId:"live-task",title:"Live",status:"active",workspace:{kind:"artifact",mode:"isolated",state:"ready"},historyGap:true,indexState:"stale"}];
  const view=normalizeSnapshot(raw);
  assert.equal(view.sessions[0].status,"active");assert.equal(view.sessions[0].workspace.kind,"artifact");
  assert.equal(view.sessions[0].historyGap,true);assert.equal(view.sessions[0].indexState,"stale");
  raw.sessions[0].workspace.kind="untrusted-kind";
  assert.equal(normalizeSnapshot(raw).sessions[0].workspace.kind,"unknown");
});

test("stable account scope restores explicit selection across GUI and host epochs",async()=>{
  let raw={...fixtureSnapshot(),scopeId:"scope-a"};
  const remembered=[];
  const m=createPresentationModel({snapshot:async()=>raw,restoreSelection:scope=>scope==="scope-a"?"fixture-rel-52":null,rememberSelection:(scope,id)=>remembered.push([scope,id])});
  await m.refresh();assert.equal(m.state.selectedId,"fixture-rel-52");
  m.select("fixture-rel-53");raw={...raw,ownerEpoch:"next",cursor:{...raw.cursor,producerEpoch:"next",sequence:0}};await m.refresh();
  assert.equal(m.state.selectedId,"fixture-rel-53");assert.deepEqual(remembered,[["scope-a","fixture-rel-53"]]);
  raw={...raw,scopeId:"other-scope"};await m.refresh();assert.equal(m.state.selectedId,null);
});


test("output authorization denial clears previously visible data",async()=>{
  const raw={...fixtureSnapshot(),scopeId:"scope-a"};let denied=false;
  const m=createPresentationModel({snapshot:async()=>raw,command:async()=>{
    if(denied)throw Error("full_presentation_permission_denied");
    return {text:"previous private output",nextSeq:1,outputAvailable:true};
  }});
  await m.refresh();m.select("fixture-rel-52");await m.loadOutput("job-a");
  assert.equal(m.state.output.text,"previous private output");
  denied=true;await m.loadOutput("job-a");
  assert.equal(m.state.connection,"denied");assert.equal(m.state.snapshot,null);
  assert.equal(m.state.output,null);assert.equal(m.state.outputLoading,false);
});

test("snapshot denial fences a pending output response and later snapshot",async()=>{
  let outputResolve,snapshotResolve,denied=false,pendingSnapshot=false;
  const raw={...fixtureSnapshot(),scopeId:"scope-a"};
  const m=createPresentationModel({snapshot:async()=>{
    if(denied)throw Error("full_desktop_authorization_unavailable");
    if(pendingSnapshot)return new Promise(resolve=>{snapshotResolve=resolve;});
    return raw;
  },command:()=>new Promise(resolve=>{outputResolve=resolve;})});
  await m.refresh();m.select("fixture-rel-52");
  const output=m.loadOutput("job-a");
  pendingSnapshot=true;const oldRefresh=m.refresh();
  denied=true;await m.refresh();
  outputResolve({text:"late private output",nextSeq:1,outputAvailable:true});
  snapshotResolve(raw);await Promise.all([output,oldRefresh]);
  assert.equal(m.state.connection,"denied");assert.equal(m.state.snapshot,null);
  assert.equal(m.state.output,null);assert.equal(m.state.outputLoading,false);
});

test("scope changes fence pending output even when the restored task ID is identical",async()=>{
  let outputResolve;
  let raw={...fixtureSnapshot(),scopeId:"scope-a"};
  const m=createPresentationModel({snapshot:async()=>raw,command:()=>new Promise(resolve=>{outputResolve=resolve;}),
    restoreSelection:()=>"fixture-rel-52"});
  await m.refresh();
  const output=m.loadOutput("job-a");
  raw={...raw,scopeId:"scope-b",cursor:{...raw.cursor,sequence:6}};
  await m.refresh();
  assert.equal(m.state.selectedId,"fixture-rel-52");
  outputResolve({text:"other account private output",nextSeq:1,outputAvailable:true});await output;
  assert.equal(m.state.snapshot.scopeId,"scope-b");assert.equal(m.state.output,null);
  assert.equal(m.state.outputLoading,false);
});


test("a confirmed stop with unknown command outcome is never labeled success",async()=>{
  const raw={...fixtureSnapshot(),scopeId:"scope-a",commands:{"job.cancel":{available:true}}};
  raw.sessions[0].job={jobId:"job-a",state:"outcome-unknown",exitCode:null};
  const m=createPresentationModel({snapshot:async()=>raw,command:async()=>({stopConfirmed:true,job:{state:"outcome-unknown"}})});
  await m.refresh();m.select("fixture-rel-52");
  await m.act("job.cancel",{taskSessionId:"fixture-rel-52",jobId:"job-a"});
  assert.equal(m.state.actionNotice,"Job stop confirmed; command outcome unknown.");
  assert.equal(jobLabel(m.state.snapshot.sessions[0].job),"Outcome unknown");
});


test("late action notices are selection-bound while authority denial still clears the account view",async()=>{
  for(const outcome of ["confirmed","error","denied"]){
    let resolve,reject;
    const raw={...fixtureSnapshot(),scopeId:"scope-a",commands:{"job.cancel":{available:true}}};
    const m=createPresentationModel({snapshot:async()=>raw,command:()=>new Promise((yes,no)=>{resolve=yes;reject=no;})});
    await m.refresh();m.select("fixture-rel-52");
    const pending=m.act("job.cancel",{taskSessionId:"fixture-rel-52",jobId:"old-job"});
    m.select("fixture-rel-53");await m.refresh();
    if(outcome==="confirmed")resolve({stopConfirmed:true,job:{state:"outcome-unknown"}});
    else reject(Error(outcome==="denied"?"full_presentation_permission_denied":"full_job_reconciliation_required"));
    const result=await pending;
    if(outcome==="confirmed")assert.equal(result.stopConfirmed,true,"definite ACK remains available for request-key cleanup");else assert.equal(result,null);
    assert.equal(m.state.selectedId,"fixture-rel-53");
    if(outcome==="denied"){assert.equal(m.state.connection,"denied");assert.equal(m.state.snapshot,null);}
    else{assert.equal(m.state.actionNotice,null);assert.equal(m.state.actionError,null);assert.equal(m.state.connection,"connected");}
  }
});

test("a previous selection cannot deliver output into the next session",async()=>{
  let finish;
  const raw={...fixtureSnapshot(),scopeId:"scope-a"};
  const m=createPresentationModel({snapshot:async()=>raw,command:()=>new Promise(resolve=>{finish=resolve;})});
  await m.refresh();m.select("fixture-rel-52");
  const output=m.loadOutput("job-a");m.select("fixture-rel-53");
  finish({text:"private previous output",nextSeq:1,outputAvailable:true});await output;
  assert.equal(m.state.output,null);assert.equal(m.state.outputLoading,false);
});
