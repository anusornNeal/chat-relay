import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createSessionProvider} from "../../packages/full-runtime/src/host/session-provider.mjs";
import {createSessionExporter,SESSION_EXPORT_MAX_BYTES} from "../../packages/full-runtime/src/host/session-export.mjs";
import {projectSnapshot} from "../../packages/full-runtime/src/host/session-projection.mjs";
import {createRemoteIntelligenceProvider} from "../../packages/full-runtime/src/host/intelligence-provider.mjs";
import {createTaskRuntime} from "../../packages/full-runtime/src/tasks/runtime.mjs";
import {createAuthorizedFullInvocation,INTELLIGENCE_BROKER_OPERATION} from "../../packages/full-contracts/remote-session.mjs";

const owner={accountId:"lifecycle-owner",agentId:"lifecycle-agent",scopes:["read","write","terminal"]};
const reader={...owner,scopes:["read"]},other={...owner,accountId:"another-owner"};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const at="2026-11-30T00:00:00.000Z";
function fixture(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"relay-host-lifecycle-")),directory=path.join(root,"state");
  let store=openSessionStore({directory,ownerEpoch:"lifecycle-epoch-1",...options}),sequence=0;
  const resources=[],release=[],pending=[];
  t.after(async()=>{for(const done of release)done();try{await Promise.allSettled(pending);for(const value of resources.reverse())await value.close();}finally{store.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}});
  const session=()=>store.ensure({principal:owner,intent:"create",idempotencyKey:"create-"+(++sequence),title:"Lifecycle fixture"}).session.taskSessionId;
  const snapshot=taskSessionId=>store.snapshot({principal:owner,taskSessionId,consumerId:"fixture"});
  const bind=(taskSessionId,kind="research")=>{
    const workspaceId="workspace-"+taskSessionId;
    const binding={workspaceId,taskSessionId,workspaceKind:kind,mode:kind==="git"?"main":"none",state:"ready",
      ...(kind==="git"?{rootRef:root,primaryRootRef:root,branch:"main",baseCommit:"b".repeat(40),baselineStatusFingerprint:"sha256:"+"c".repeat(64)}:{})};
    store.setWorkspace({principal:owner,taskSessionId,expectedRevision:snapshot(taskSessionId).session.revision,binding});
    return binding;
  };
  const finish=taskSessionId=>{const before=snapshot(taskSessionId).session;return store.checkpoint({principal:owner,taskSessionId,expectedRevision:before.revision,facts:before.facts,status:"completed"});};
  return {root,directory,resources,release,pending,session,snapshot,bind,finish,get store(){return store;},
    restart(){store.close();store=openSessionStore({directory,ownerEpoch:"lifecycle-epoch-2",...options});}};
}
function history(taskSessionId,sequence,large=false){
  const suffix=large?"x".repeat(100):"";
  return {type:"tool.completed",taskSessionId,requestId:"request-"+sequence+suffix,producerEpoch:"history-"+suffix,
    sequence,at,action:"read."+suffix,activityId:"activity-"+suffix,toolCallId:"call-"+suffix,jobId:"history-job-"+suffix,ok:true,
    command:"PRIVATE_COMMAND_NOT_RETAINED",rawOutput:"PRIVATE_OUTPUT_NOT_RETAINED"};
}

test("confirmed export pages contain all retained records, enforce bytes and exclude private storage/launch data",t=>{
  const f=fixture(t,{historyLimit:80}),taskSessionId=f.session(),binding=f.bind(taskSessionId,"git");
  fs.writeFileSync(path.join(f.root,"kept.txt"),"workspace content stays local");
  f.store.checkpoint({principal:owner,taskSessionId,expectedRevision:2,facts:{
    requirements:Array.from({length:32},(_,i)=>i+" "+"r".repeat(450)),summary:"Authorization: Bearer fixture-private-secret"}});
  const revision={workspaceId:binding.workspaceId,generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"};
  f.store.publishWorkspaceRevision({principal:owner,taskSessionId,workspaceId:binding.workspaceId,expectedGeneration:0,revision});
  for(let i=0;i<40;i++){
    const jobId="job-"+String(i).padStart(3,"0"),attemptId="attempt-"+i,ownerEpoch=f.store.ownerEpoch;
    f.store.reserveOwnedJob({principal:owner,taskSessionId,workspaceId:binding.workspaceId,jobId,attemptId,
      requestFingerprint:"d".repeat(64),recovery:{protocol:"windows-job-guard-v1",token:"e".repeat(64)},
      claims:[{resourceId:"resource-"+String(i).padStart(3,"0"),taskSessionId,ownerEpoch,attemptId,mode:"write",state:"reserved"}]});
    f.store.finishOwnedJob({principal:owner,taskSessionId,jobId,event:{jobId,attemptId,ownerEpoch,sequence:1,state:"exited",exitCode:0}});
  }
  const events=Array.from({length:100},(_,i)=>history(taskSessionId,i+1,true));
  for(let i=0;i<events.length;i+=64)f.store.appendHistory({principal:owner,taskSessionId,events:events.slice(i,i+64)});
  assert.equal(f.snapshot(taskSessionId).jobs.length,24,"screen snapshot is intentionally smaller than export");
  const exporter=createSessionExporter({store:f.store}),input={principal:reader,taskSessionId,confirmed:true};
  const first=exporter.page(input),pages=[],records={},seen=new Set();let cursor;
  do{
    const page=exporter.page({...input,...(cursor?{cursor}:{})});
    assert.equal(page.exportId,first.exportId);assert.equal(page.revision,first.revision);
    assert.ok(Buffer.byteLength(JSON.stringify(page),"utf8")<=SESSION_EXPORT_MAX_BYTES);
    assert.equal(page.offset,records[page.section]?.length??0);
    (records[page.section]??=[]).push(...page.items);pages.push(page);
    assert.equal(page.complete,page.nextCursor===null);
    if(page.nextCursor){assert.match(page.nextCursor,/^[A-Za-z0-9_-]{1,512}$/);assert.equal(seen.has(page.nextCursor),false);seen.add(page.nextCursor);}
    cursor=page.nextCursor;assert.ok(pages.length<20);
  }while(cursor);
  assert.deepEqual(exporter.page(input),first,"same retained dataset gives the same first page and cursor");
  assert.equal(records.jobs.length,40);assert.equal(records.claims.length,40);assert.equal(records.history.length,80);
  assert.deepEqual(records.jobs.map(j=>j.jobId),Array.from({length:40},(_,i)=>"job-"+String(i).padStart(3,"0")));
  assert.deepEqual(records.history.map(h=>h.storeSequence),Array.from({length:80},(_,i)=>i+21));
  assert.ok(pages.filter(p=>p.section==="history").length>1);
  assert.ok(pages.some(p=>p.section==="history"&&p.items.length<64&&!p.complete),"byte cap also bounds pages below the record cap");
  assert.deepEqual(first.retention.history,{floor:20,sequence:100,retained:80,pruned:true});
  assert.deepEqual(first.retention.counts,{session:1,workspace:1,workspaceRevision:1,jobs:40,claims:40,history:80});
  assert.deepEqual(records.workspaceRevision,[revision]);
  const serialized=JSON.stringify(records);
  for(const forbidden of ["requestFingerprint","recovery","rootRef","primaryRootRef","baselineStatusFingerprint","fixture-private-secret","PRIVATE_COMMAND_NOT_RETAINED","PRIVATE_OUTPUT_NOT_RETAINED","d".repeat(64),"e".repeat(64)])
    assert.equal(serialized.includes(forbidden),false,forbidden);
  assert.equal(serialized.includes(f.root),false);
  assert.match(records.session[0].facts.summary,/redacted credential/);
  assert.match(first.omissions.join(" "),/pruned history/);
  assert.equal(fs.readFileSync(path.join(f.root,"kept.txt"),"utf8"),"workspace content stays local");
});

test("export cursor revalidates scope, epoch and jobs/claims/history/revision beyond the session CAS revision",t=>{
  const f=fixture(t),taskSessionId=f.session(),binding=f.bind(taskSessionId,"git"),otherTask=f.session();
  const jobId="live-job",attemptId="live-attempt",ownerEpoch=f.store.ownerEpoch;
  f.store.registerJob({principal:owner,taskSessionId,jobId,attemptId,ownerEpoch});
  const claim={resourceId:"claim",taskSessionId,ownerEpoch,attemptId,mode:"write",state:"reserved"};
  f.store.setClaim({principal:owner,taskSessionId,claim});
  let exporter=createSessionExporter({store:f.store});
  const input={principal:reader,taskSessionId,confirmed:true},sessionRevision=f.snapshot(taskSessionId).session.revision;
  const staleAfter=mutate=>{
    const cursor=exporter.page(input).nextCursor;assert.ok(cursor);mutate();
    assert.equal(f.snapshot(taskSessionId).session.revision,sessionRevision);
    assert.throws(()=>exporter.page({...input,cursor}),{code:"full_export_stale_cursor"});
  };
  staleAfter(()=>f.store.recordJobEvent({principal:owner,taskSessionId,jobId,event:{jobId,attemptId,ownerEpoch,sequence:1,state:"running"}}));
  staleAfter(()=>f.store.setClaim({principal:owner,taskSessionId,claim:{...claim,state:"released"}}));
  staleAfter(()=>f.store.appendHistory({principal:owner,taskSessionId,events:[history(taskSessionId,1)]}));
  staleAfter(()=>f.store.publishWorkspaceRevision({principal:owner,taskSessionId,workspaceId:binding.workspaceId,expectedGeneration:0,
    revision:{workspaceId:binding.workspaceId,generation:1,fingerprint:"sha256:"+"f".repeat(64),coverage:"complete"}}));
  const cursor=exporter.page(input).nextCursor;
  assert.throws(()=>exporter.page({...input,principal:other}),{code:"full_unauthorized"});
  assert.throws(()=>exporter.page({...input,taskSessionId:otherTask,cursor}),{code:"full_invalid_cursor"});
  assert.throws(()=>exporter.page({...input,confirmed:false}),{code:"full_export_confirmation_required"});
  assert.throws(()=>exporter.page({...input,cursor:"invalid-cursor"}),{code:"full_invalid_cursor"});
  const forged=JSON.parse(Buffer.from(cursor,"base64url").toString("utf8"));forged[5]++;
  assert.throws(()=>exporter.page({...input,cursor:Buffer.from(JSON.stringify(forged)).toString("base64url")}),{code:"full_invalid_cursor"});
  f.restart();exporter=createSessionExporter({store:f.store});
  assert.throws(()=>exporter.page({...input,cursor}),{code:"full_export_stale_cursor"});
  assert.notEqual(exporter.page(input).ownerEpoch,ownerEpoch);
});

test("snapshot and export share the same narrow verification/workspace projection",()=>{
  const revision={workspaceId:"workspace",generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"};
  const raw={jobs:[{jobId:"job",state:"outcome-unknown",stopConfirmed:true,requestFingerprint:"private-fingerprint",recovery:{token:"private-token"},
    verification:{check:{checkId:"check",actionRef:"private-action"},revision,observationState:"unknown",inputs:[{key:"private-key"}],environment:"private-environment"}}],
    workspace:{workspaceId:"workspace",taskSessionId:"task",mode:"main",workspaceKind:"git",state:"ready",rootRef:"private-root",primaryRootRef:"private-primary",branch:"main"}};
  const projected=projectSnapshot(raw);
  assert.deepEqual(projected.jobs[0],{jobId:"job",state:"outcome-unknown",stopConfirmed:true,verification:{checkId:"check",revision,observationState:"unknown"}});
  assert.doesNotMatch(JSON.stringify(projected),/private-/);
  assert.equal(raw.workspace.rootRef,"private-root","projection does not mutate the trusted record");
});

test("scoped forgetting rejects pre-engine/active work, fences commit and preserves other real context deliveries",async t=>{
  const f=fixture(t),ids=Array.from({length:4},()=>f.session()),bindings=ids.map(id=>f.bind(id));
  const [a,b,c,d]=ids,gate=deferred(),entered=deferred(),commitGate=deferred(),commitEntered=deferred();
  f.release.push(gate.resolve,commitGate.resolve);
  let held=false;
  const facade={...f.store,snapshot(args){
    if(args.consumerId==="held-consumer"&&!held){held=true;entered.resolve();return gate.promise.then(()=>f.store.snapshot(args));}
    return f.store.snapshot(args);
  }};
  const engine=createRemoteIntelligenceProvider({store:facade,taskRuntime:createTaskRuntime({store:facade})});f.resources.push(engine);
  const call=(taskSessionId,operation,input={})=>engine.run({operation,input:{taskSessionId,...input},principal:owner},
    {workspaceId:bindings[ids.indexOf(taskSessionId)].workspaceId,verifiedRoot:null});
  const packB=(await call(b,"full.intelligence.context",{consumerId:"consumer-b"})).pack;
  const packC=(await call(c,"full.intelligence.context",{consumerId:"consumer-c"})).pack;
  let commits=0;
  const pending=call(a,"full.intelligence.context",{consumerId:"held-consumer"});f.pending.push(pending);
  await assert.rejects(engine.forgetSession({principal:owner,taskSessionId:a},()=>{commits++;}),{code:"full_session_busy"});
  await entered.promise;
  await assert.rejects(engine.forgetSession({principal:owner,taskSessionId:a},()=>{commits++;}),{code:"full_session_busy"});
  assert.equal(commits,0);
  gate.resolve();await pending;
  const closed=f.finish(a);
  const forgetting=engine.forgetSession({principal:owner,taskSessionId:a},async()=>{
    commitEntered.resolve();await commitGate.promise;commits++;
    return f.store.deleteSession({principal:owner,taskSessionId:a,confirmed:true,expectedRevision:closed.revision});
  });
  f.pending.push(forgetting);
  await commitEntered.promise;
  await assert.rejects(call(a,"full.intelligence.context",{consumerId:"late"}),{code:"full_session_busy"});
  assert.equal(f.snapshot(a).session.status,"completed","no ACK or deletion before actual commit");
  commitGate.resolve();assert.equal((await forgetting).acknowledged,true);assert.equal(commits,1);
  // A deleted entry must free its slot. Creating D must not evict B or C;
  // their already-issued deliveries remain valid within their own scopes.
  await call(d,"full.intelligence.context",{consumerId:"consumer-d"});
  assert.equal((await call(b,"full.intelligence.acknowledge",{consumerId:"consumer-b",deliveryId:packB.deliveryId})).acknowledged,true);
  assert.equal((await call(c,"full.intelligence.acknowledge",{consumerId:"consumer-c",deliveryId:packC.deliveryId})).acknowledged,true);
  assert.throws(()=>f.snapshot(a),{code:"full_unauthorized"});
});

test("host abort after idle cache close never commits delete; later success is logical and retry cannot invent ACK",async t=>{
  const f=fixture(t),taskSessionId=f.session(),binding=f.bind(taskSessionId);const closed=f.finish(taskSessionId);
  f.store.close();
  const provider=createSessionProvider();f.resources.push(provider);
  const ownerEpoch="provider-epoch";
  await provider.initialize({ownerEpoch,configuration:{sessionDirectory:f.directory,agentId:owner.agentId},
    allowedCapabilities:["full.sessions","full.sessions.lifecycle","full.intelligence"]});
  const invoke=(operation,input,signal=new AbortController().signal)=>{
    const invocation=createAuthorizedFullInvocation({operation,input},owner);
    return provider.operations[operation].handler(invocation,{taskSessionId:input.taskSessionId,ownerEpoch,signal});
  };
  const context=async(operation,input)=>{
    const invocation=createAuthorizedFullInvocation({operation,input:{taskSessionId,...input}},owner);
    return provider.operations[INTELLIGENCE_BROKER_OPERATION].handler({invocation,workspaceId:binding.workspaceId,verifiedRoot:null},
      {taskSessionId,ownerEpoch,signal:new AbortController().signal});
  };
  const pack=(await context("full.intelligence.context",{consumerId:"reader"})).pack;
  const controller=new AbortController();
  const deletion=invoke("full.session.delete",{taskSessionId,confirmed:true,expectedRevision:closed.revision},controller.signal);
  controller.abort();
  await assert.rejects(deletion,{code:"full_cancelled_before_start"});
  assert.equal((await invoke("full.session.export",{taskSessionId,confirmed:true})).items[0].taskSessionId,taskSessionId);
  await context("full.intelligence.context",{consumerId:"reader"});
  await assert.rejects(context("full.intelligence.acknowledge",{consumerId:"reader",deliveryId:pack.deliveryId}),/full_context_delivery_unavailable/);
  const ack=await invoke("full.session.delete",{taskSessionId,confirmed:true,expectedRevision:closed.revision});
  assert.deepEqual(ack,{acknowledged:true,taskSessionId,deletion:"logical",workspaceFilesDeleted:false,forensicErasure:false});
  await assert.rejects(invoke("full.session.delete",{taskSessionId,confirmed:true,expectedRevision:closed.revision}),{code:"full_unauthorized"});
  await assert.rejects(invoke("full.session.export",{taskSessionId,confirmed:true}),{code:"full_unauthorized"});
});
