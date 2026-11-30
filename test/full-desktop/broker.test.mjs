import test from "node:test";
import assert from "node:assert/strict";
import {createDesktopService,redactPresentationText} from "../../agent/full-desktop-broker.mjs";

const principal={accountId:"owner-a",agentId:"agent-a",scopes:["read","write","terminal"]};
const cursor={consumerId:"gui-a",producerEpoch:"host-a",sequence:1};
const createInput={title:"Task",idempotencyKey:"request-a"};

test("desktop commands bind local authority and never expose a generic Core proxy",async()=>{
  const calls=[];
  const service=createDesktopService({principal:{...principal,scopes:["read","write"]},allowTerminal:false,dispatch:async p=>{calls.push(p);return {ok:true,result:{acknowledged:true,session:{taskSessionId:"s-a",title:"Task"}}};}});
  for(const [action,input] of [
    ["terminal.exec",{command:"whoami"}],
    ["session.create",{...createInput,principal:{accountId:"other"}}],
    ["workspace.ensure",{taskSessionId:"s-a",kind:"git",repoPath:"C:\\repo",mode:"isolated"}],
    ["job.output",{taskSessionId:"s-a",jobId:"job-a"}]
  ])await assert.rejects(service.command({action,input}),/full_/);
  assert.equal(calls.length,0);
  const result=await service.command({action:"session.create",input:createInput});
  assert.equal(result.session.taskSessionId,"s-a");
  assert.deepEqual(calls[0].principal,{accountId:"owner-a",agentId:"agent-a",scopes:["read","write"]});
  assert.equal(calls[0].operation,"full.session.ensure");
});

test("artifact workspace choice keeps a separate root and does not require terminal authority",async()=>{
  const calls=[];
  const service=createDesktopService({principal:{...principal,scopes:["read","write"]},allowTerminal:false,dispatch:async invocation=>{calls.push(invocation);return {ok:true,result:{binding:{workspaceKind:"artifact",mode:"isolated",state:"ready"}}};}});
  const input={taskSessionId:"s-artifact",kind:"artifact",mode:"isolated",artifactRoot:"C:\\Artifacts"};
  const result=await service.command({action:"workspace.ensure",input});
  assert.equal(result.binding.workspaceKind,"artifact");
  assert.deepEqual(calls[0].input,input);
  assert.deepEqual(calls[0].principal.scopes,["read","write"]);
  await assert.rejects(service.command({action:"workspace.ensure",input:{...input,repoPath:"C:\\repo"}}),/full_/);
  await assert.rejects(service.command({action:"workspace.ensure",input:{...input,kind:"research",mode:"none"}}),/full_/);
  assert.equal(calls.length,1);
});

test("out-of-order authorization cannot resurrect a revoked grant",async()=>{
  const pending=[];let effects=0;
  const service=createDesktopService({principal,allowTerminal:true,authorizePrincipal:()=>new Promise(resolve=>pending.push(resolve)),dispatch:async()=>{effects++;return {ok:true,result:{}};}});
  const first=assert.rejects(service.command({action:"session.create",input:createInput}),/full_presentation_permission_denied/);
  const second=assert.rejects(service.command({action:"session.create",input:{...createInput,idempotencyKey:"request-b"}}),/full_presentation_permission_denied/);
  assert.equal(pending.length,2);
  pending[1]({...principal,scopes:["read"]});await second;
  pending[0](principal);await first;
  assert.equal(effects,0);
});

test("cancelled authorization never dispatches a late GUI mutation",async()=>{
  let finish,effects=0;
  const controller=new AbortController();
  const service=createDesktopService({principal,allowTerminal:true,authorizePrincipal:()=>new Promise(resolve=>{finish=resolve;}),dispatch:async()=>{effects++;return {ok:true,result:{}};}});
  const done=assert.rejects(service.command({action:"session.create",input:createInput,signal:controller.signal}),/full_cancelled_before_start/);
  controller.abort();finish(principal);await done;assert.equal(effects,0);
});

test("projection is UTF-8 bounded and selected detail preserves explicit omission",async()=>{
  const rows=Array.from({length:32},(_,i)=>({taskSessionId:"session-"+i,title:"ก".repeat(200),projectKey:"ข".repeat(200),status:"running",revision:1}));
  const service=createDesktopService({principal,dispatch:async p=>({ok:true,result:p.operation==="full.session.list"?{items:rows,next:"session-31"}:{session:{...rows[0],facts:{changedFiles:Array.from({length:128},(_,i)=>"folder"+i+"/"+"ก".repeat(480)),blockers:Array.from({length:8},()=>"ข".repeat(512))}},workspace:{mode:"isolated",state:"ready",branch:"branch-a"},jobs:[],history:[],jobSummary:{omitted:0},claimSummary:{omitted:0}}})});
  const view=await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:"session-0"}});
  assert.ok(Buffer.byteLength(JSON.stringify(view))<=56000);
  assert.equal(view.detail.taskSessionId,"session-0");assert.equal(view.detail.detailPartial,true);
  assert.equal(view.commands["job.output"].available,false);
  assert.equal(view.sessions.some(s=>Object.hasOwn(s,"accountId")),false);
});

test("owned output is bounded and common credentials spanning chunks are redacted",async()=>{
  const service=createDesktopService({principal,allowTerminal:true,dispatch:async p=>({ok:true,result:{job:{jobId:p.input.jobId,state:"running"},outputAvailable:true,chunks:[{text:"prefix access_token=very-"},{text:"private-value\nBearer abcdefghijklmnopqrstuv\n"}],nextSeq:2}})});
  const result=await service.command({action:"job.output",input:{taskSessionId:"s-a",jobId:"job-a"}});
  assert.equal(result.text.includes("private-value"),false);assert.equal(result.text.includes("abcdefghijklmnopqrstuv"),false);
  assert.equal(result.text.includes("[redacted]"),true);
  assert.equal(redactPresentationText("-----BEGIN PRIVATE KEY-----\nsecret"),"[private key redacted]");
  assert.equal(redactPresentationText("x".repeat(11999)+"😀").isWellFormed(),true,"display truncation must not emit an unpaired UTF-16 surrogate to the native JSON reader");
});

test("snapshot and output reads cannot create an invalidation feedback loop",()=>{
  const service=createDesktopService({principal,dispatch:async()=>({ok:true,result:{}})});
  for(const operation of ["full.session.list","full.session.snapshot","full.job.read"])assert.equal(service.completed({principal,operation,input:{taskSessionId:"s-a"}},{ok:true}),false);
  assert.equal(service.completed({principal:{...principal,accountId:"other"},operation:"full.task.status",input:{taskSessionId:"s-a"}},{ok:true}),false);
  assert.equal(service.completed({principal,operation:"full.task.status",input:{taskSessionId:"s-a"}},{ok:true}),true);
});
