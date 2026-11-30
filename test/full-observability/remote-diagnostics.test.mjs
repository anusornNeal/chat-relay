import test from "node:test";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {createRemoteDiagnostics} from "../../agent/full-remote-diagnostics.mjs";
import {FullResourceAdmission} from "../../agent/full-resources.mjs";
import {createDiagnostics} from "../../packages/full-runtime/src/observability/diagnostics.mjs";
import {REMOTE_DIAGNOSTICS_OPERATIONS} from "../../packages/full-contracts/remote-session.mjs";

const principal={accountId:"owner",agentId:"agent",scopes:["read"]};
const artifact={capabilities:["full.diagnostics"],executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url))};
function invocation(operation,taskSessionId="task",input={}){
  return {action:"full.invoke",operation,input:{taskSessionId,...input},
    principal:{...principal,scopes:operation==="full.diagnostics.mode"?["read","write"]:["read"]}};
}
const parsed=call=>({operation:call.operation,input:call.input,principal:call.principal});
async function fixture(extra={}){
  const calls=[];
  const admission=new FullResourceAdmission();
  const host={operations:REMOTE_DIAGNOSTICS_OPERATIONS,ownerEpoch:"epoch",request:async(operation,call)=>{
    calls.push({operation,call});
    if(call.input.taskSessionId!=="task"||call.principal.accountId!=="owner")throw Object.assign(new Error("full_unauthorized"),{code:"full_unauthorized"});
    return {task:{revision:4,title:"private-value"},workspace:{root:"private-value"},blockers:["private-value"],
      gates:{workspaceReady:true,jobsUnresolved:0,claimsUnresolved:0,recordedEvidence:2},...extra};
  }};
  return {diagnostics:await createRemoteDiagnostics({host,artifact,scheduler:{fullAdmission:admission}}),admission,calls};
}
test("remote mode/export authorizes original operation and exact scopes before exposing data",async()=>{
  const {diagnostics:d,calls,admission}=await fixture();
  const mode=invocation("full.diagnostics.mode","task",{mode:"profile",confirmed:true,durationMs:1000});
  assert.equal((await d.configure(mode,parsed(mode))).mode,"profile");
  assert.equal(calls[0].operation,"full.diagnostics.mode");
  assert.deepEqual(calls[0].call.principal.scopes,["read","write"]);
  const work=invocation("full.workspace.read","task",{relativePath:"private-value"});
  d.completed(parsed(work),{ok:true,result:{content:"private-value"}},performance.now()-2);
  d.completed(parsed(work),{ok:false,error:"full_stale_content_private_value"},performance.now()-3);
  const exp=invocation("full.diagnostics.export","task",{confirmed:true});
  const exported=await d.exportSnapshot(exp,parsed(exp));
  assert.equal(JSON.stringify(exported).includes("private-value"),false);
  assert.equal(JSON.stringify(exported).includes("private_value"),false);
  assert.equal(exported.activity.events[1].failure,"conflict");
  assert.equal(exported.activity.metrics.actions[0].failures,1);
  assert.equal(exported.activity.instrumentation.samples,2);
  assert.equal(exported.live.resources.memory.scope,"core-process-only");
  assert.equal(admission.sampler,null);
  const foreign=invocation("full.diagnostics.mode","foreign",{mode:"debug",confirmed:true});
  await assert.rejects(d.configure(foreign,parsed(foreign)),/unauthorized/);
  const missingConfirmation=invocation("full.diagnostics.export");
  await assert.rejects(d.exportSnapshot(missingConfirmation,parsed(missingConfirmation)),/confirmation_required/);
  d.close();
});
test("failed foreign task probes do not evict an authorized diagnostic ring",async()=>{
  const {diagnostics:d}=await fixture(),snapshot=invocation("full.diagnostics.snapshot");
  const first=await d.snapshot(snapshot,parsed(snapshot));
  for(let i=0;i<40;i++){
    const probe=invocation("full.session.snapshot","foreign-"+i);
    d.completed(parsed(probe),{ok:false,error:"full_unauthorized"},performance.now());
  }
  const next=invocation("full.diagnostics.snapshot","task",{cursor:first.activity.cursor});
  assert.equal((await d.snapshot(next,parsed(next))).activity.gap,false);
});
test("large diagnostic replies stay bounded with visible omissions and unchanged unresolved gates",async()=>{
  const {diagnostics:d}=await fixture({
    task:{revision:4,steps:Array.from({length:24},(_,i)=>({stepId:"step-"+i,title:"x".repeat(512)}))},
    jobs:Array.from({length:24},(_,i)=>({jobId:"job-"+i,state:"running",metadata:"x".repeat(1400)})),
    jobSummary:{total:24,unresolved:24,omitted:0},
    gates:{workspaceReady:true,jobsUnresolved:24,claimsUnresolved:24,recordedEvidence:2}
  });
  const mode=invocation("full.diagnostics.mode","task",{mode:"debug",confirmed:true});
  await d.configure(mode,parsed(mode));
  const work=invocation("full.workspace.read");
  for(let i=0;i<32;i++)d.completed(parsed(work),{ok:true,result:{job:{jobId:"j".repeat(128)}}},performance.now(),{requestId:"r".repeat(125)+String(i)});
  const snapshot=invocation("full.diagnostics.snapshot");
  const result=await d.snapshot(snapshot,parsed(snapshot));
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=56000);
  assert.equal(result.partial,true);assert.equal(result.activity.gap,true);
  assert.ok(result.activity.omittedFromResponse>0);
  assert.equal(result.gates.jobsUnresolved,24);assert.equal(result.gates.claimsUnresolved,24);
});
test("retained diagnostic aggregates expire with events and do not grow by action text",()=>{
  let now=0;
  const scope={accountId:"owner",agentId:"agent",taskSessionId:"task"};
  const d=createDiagnostics({scope,capacity:2,retentionMs:100,clock:()=>now});
  d.ingest({principal:scope,events:[1,2,3].map(sequence=>({type:"tool.completed",requestId:"r"+sequence,
    producerEpoch:"epoch",sequence,taskSessionId:"task",action:"secret-"+sequence,ok:false,failure:"secret",
    durationMs:2}))});
  const view=d.read({principal:scope});
  assert.equal(view.metrics.retained,2);assert.equal(view.metrics.actions.length,1);
  assert.equal(view.metrics.actions[0].action,"other");assert.equal(view.metrics.actions[0].failures,2);
  assert.equal(view.events[0].failure,"unknown");
  now=101;
  assert.deepEqual(d.read({principal:scope}).metrics.actions,[]);
});

test("logical deletion forgets scoped diagnostic data and cannot seed a new ring from its own completion",async()=>{
  const {diagnostics:d}=await fixture();
  const mode=invocation("full.diagnostics.mode","task",{mode:"profile",confirmed:true,durationMs:1000});
  await d.configure(mode,parsed(mode));
  const work=invocation("full.workspace.read");
  d.completed(parsed(work),{ok:true,result:{}},performance.now());
  const exp=invocation("full.diagnostics.export","task",{confirmed:true});
  const before=await d.exportSnapshot(exp,parsed(exp));
  assert.equal(before.activity.events.length,1);assert.equal(before.activity.mode,"profile");
  assert.equal(d.forgetSession({...principal,accountId:"foreign",taskSessionId:"task"}),false);
  assert.equal((await d.exportSnapshot(exp,parsed(exp))).activity.events.length,1);
  assert.equal(d.forgetSession({...principal,taskSessionId:"task"}),true);
  d.completed(parsed(invocation("full.session.delete")),{ok:true,result:{acknowledged:true}},performance.now());
  d.completed(parsed(work),{ok:false,error:"full_unauthorized"},performance.now());
  const after=await d.exportSnapshot(exp,parsed(exp));
  assert.equal(after.activity.events.length,0);assert.equal(after.activity.mode,"normal");
  assert.equal(after.activity.instrumentation.samples,0);
  d.close();
});

test("resource metrics reuse existing sampler and never start idle polling",()=>{
  let samples=0;
  const admission=new FullResourceAdmission({samplePressure:()=>{samples++;return {memoryPressure:false};}});
  assert.equal(admission.snapshot().resourceMetrics,undefined);assert.equal(samples,0);assert.equal(admission.sampler,null);
  const measured=admission.observeResources();
  assert.ok(measured.memory.rssBytes>0);assert.equal(measured.cpu.percent,null);
  measured.memory.rssBytes=-1;
  assert.ok(admission.observeResources().memory.rssBytes>0);assert.equal(samples,1);
  assert.equal(admission.sampler,null);
});
