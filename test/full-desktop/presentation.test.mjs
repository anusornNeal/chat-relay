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
test("refreshes share one physical flight, coalesce latest intent, and fence disconnect",async()=>{
  const pending=[];let secondStarted;
  const second=new Promise(resolve=>{secondStarted=resolve;});
  const m=createPresentationModel({snapshot:()=>new Promise(resolve=>{
    pending.push(resolve);if(pending.length===2)secondStarted();
  })});
  const a=m.refresh(),b=m.refresh();
  assert.equal(a,b,"callers await the same physical drain");
  assert.equal(pending.length,1,"a second request is queued rather than overlapping");
  const raw=fixtureSnapshot();pending[0](raw);await second;
  pending[1]({...raw,cursor:{...raw.cursor,sequence:7}});await Promise.all([a,b]);
  assert.equal(m.state.snapshot.cursor.sequence,7);assert.equal(m.state.loading,false);
  const c=m.refresh();m.disconnected();
  assert.equal(m.state.loading,true,"disconnect invalidates delivery, not the active permit");
  pending[2](raw);await c;
  assert.equal(m.state.connection,"disconnected");assert.equal(m.state.snapshot.cursor.sequence,7);
  assert.equal(m.state.loading,false);
  const d=m.refresh(),e=m.refresh();m.dispose();pending[3](raw);
  await Promise.all([d,e]);assert.equal(pending.length,4,"dispose drains the active request without starting the queued one");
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

test("queued snapshot denial clears the account view and fences pending output",async()=>{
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
  denied=true;const deniedRefresh=m.refresh();
  snapshotResolve(raw);await Promise.all([oldRefresh,deniedRefresh]);
  assert.equal(m.state.connection,"denied");assert.equal(m.state.snapshot,null);
  assert.equal(m.state.outputLoading,true,"the denied view does not release the still-pending output permit");
  outputResolve({text:"late private output",nextSeq:1,outputAvailable:true});await output;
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

test("an unavailable owned selection clears output and saved ID, while off-page selection stays valid",async()=>{
  const base={...fixtureSnapshot(),scopeId:"scope-a"},selectedId=base.sessions[0].taskSessionId;
  const saved=new Map([["scope-a",selectedId]]),remembered=[];
  let raw={...base,detail:base.sessions[0],selectedUnavailable:false},pendingOutput,pendingSnapshot,holdOutput=false,holdSnapshot=false;
  const m=createPresentationModel({snapshot:async()=>{
    if(holdSnapshot){holdSnapshot=false;return new Promise(resolve=>{pendingSnapshot=resolve;});}
    return raw;
  },command:async()=>{
    if(holdOutput)return new Promise(resolve=>{pendingOutput=resolve;});
    return {text:"CURRENT_PRIVATE_OUTPUT",nextSeq:1,outputAvailable:true};
  },restoreSelection:scope=>saved.get(scope)??null,rememberSelection:(scope,id)=>{
    remembered.push([scope,id]);if(id)saved.set(scope,id);else saved.delete(scope);
  }});
  await m.refresh();assert.equal(m.state.selectedId,selectedId);
  await m.loadOutput("job-a");
  raw={...raw,sessions:raw.sessions.filter(s=>s.taskSessionId!==selectedId)};
  await m.refresh();assert.equal(m.state.selectedId,selectedId,"absence from this page never implies deletion");
  assert.equal(m.state.output.text,"CURRENT_PRIVATE_OUTPUT");
  holdOutput=true;const oldOutput=m.loadOutput("job-a");
  holdSnapshot=true;const oldSnapshot=m.refresh();
  const captured=raw;
  raw={...raw,selectedUnavailable:true,detail:null,cursor:{...raw.cursor,sequence:raw.cursor.sequence+1}};
  const current=m.refresh();pendingSnapshot(captured);await Promise.all([oldSnapshot,current]);
  assert.equal(m.state.selectedId,null);assert.equal(m.state.output,null);
  assert.equal(m.state.outputLoading,true,"data is cleared while the physical output request drains");
  assert.equal(saved.has("scope-a"),false);assert.deepEqual(remembered.at(-1),["scope-a",null]);
  pendingOutput({text:"LATE_DELETED_OUTPUT",nextSeq:99,outputAvailable:true});await oldOutput;
  assert.equal(m.state.selectedId,null);assert.equal(m.state.output,null);assert.equal(m.state.snapshot.detail,null);
  assert.equal(m.state.outputLoading,false);assert.match(m.state.actionNotice,/unavailable/);
  raw={...raw,selectedUnavailable:false};await m.refresh();
  assert.equal(m.state.selectedId,null,"a later refresh does not restore the deleted saved ID");
});

test("one invalidation drains a single-permit transport and applies the current deleted selection",async()=>{
  const base={...fixtureSnapshot(),scopeId:"scope-a",commands:{"job.cancel":{available:true}}},selectedId=base.sessions[0].taskSessionId;
  let raw={...base,detail:base.sessions[0],selectedUnavailable:false},holdSnapshot=false,finishSnapshot,finishOutput;
  let snapshotActive=false,commandActive=false,snapshotCalls=0,commandCalls=0,overlaps=0;
  const m=createPresentationModel({snapshot:async()=>{
    if(snapshotActive){overlaps++;throw Error("snapshot_busy");}
    snapshotActive=true;snapshotCalls++;
    try{
      if(holdSnapshot){holdSnapshot=false;return await new Promise(resolve=>{finishSnapshot=resolve;});}
      return raw;
    }finally{snapshotActive=false;}
  },command:async()=>{
    if(commandActive){overlaps++;throw Error("command_busy");}
    commandActive=true;commandCalls++;
    try{return await new Promise(resolve=>{finishOutput=resolve;});}finally{commandActive=false;}
  }});
  await m.refresh();m.select(selectedId);
  const oldOutput=m.loadOutput("job-a");holdSnapshot=true;const oldSnapshot=m.refresh();
  const captured={...raw,detail:{...raw.detail,summary:"OLD_SNAPSHOT_AFTER_EVENT"}};
  const cursor={...base.cursor,sequence:base.cursor.sequence+1};
  raw={...raw,detail:null,selectedUnavailable:true,cursor};
  assert.equal(m.events({kind:"events",cursor}),true);
  assert.equal(m.state.loading,true);assert.equal(m.state.outputLoading,true);assert.equal(m.state.busy,true);
  await m.loadOutput("job-a");
  assert.equal(await m.act("job.cancel",{taskSessionId:selectedId,jobId:"job-a"}),null);
  assert.equal(commandCalls,1,"logical invalidation must not release the shared command permit");
  finishSnapshot(captured);await oldSnapshot;
  assert.equal(snapshotCalls,3,"the lone event schedules exactly one current snapshot after the old one drains");
  assert.equal(m.state.selectedId,null);assert.equal(m.state.snapshot.detail,null);assert.equal(m.state.output,null);
  assert.equal(m.state.connection,"connected");assert.equal(m.state.loading,false);assert.equal(m.state.outputLoading,true);
  finishOutput({text:"DELETED_OUTPUT_AFTER_EVENT",nextSeq:1,outputAvailable:true});await oldOutput;
  assert.equal(m.state.output,null);assert.equal(m.state.outputLoading,false);assert.equal(m.state.busy,false);
  assert.equal(overlaps,0,"neither snapshot_busy nor command_busy was generated");
  assert.equal(snapshotCalls,3,"output settlement does not duplicate the already-drained current refresh");
  // Even a newly requested response older than the authenticated event cannot
  // repopulate detail. Only the matching/newer cursor is current authority.
  raw={...raw,cursor:base.cursor,detail:{...base.sessions[0],summary:"OLD_CURSOR_AFTER_EVENT"}};
  await m.refresh();assert.equal(m.state.snapshot.detail,null);
  assert.equal(m.events({kind:"events",cursor}),false,"duplicate invalidation is ignored");
});
