import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {createAuthorizedFullInvocation,parseRemoteFullRequest,parseAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";
import {startRemoteFull,takeFullBootstrap,FULL_STARTUP_EXIT_CODE} from "../../agent/full-session-dispatch.mjs";
import {AGENT_UPGRADE_EXIT_CODE} from "../../agent/lifecycle.mjs";
import {shouldRestartAgent} from "../../cli/remote.mjs";
import {supportedFullNode,inspectFullSchema,fullStateDirectory} from "../../cli/full-launch.mjs";

const agentId="remote-fixture",owner={accountId:"owner",agentId},other={accountId:"other",agentId};
const make=(operation,input,p=owner)=>createAuthorizedFullInvocation({operation,input},p);

test("public Full contract rejects authority, unsupported effects and observed evidence",()=>{
  for(const request of [
    {operation:"full.invoke",input:{}},
    {operation:"fs.write",input:{}},
    {operation:"full.internal.workspace.set",input:{}},
    {operation:"full.workspace.ensure",input:{taskSessionId:"task",kind:"git",mode:"unknown",repoPath:"/repo"}},
    {operation:"full.workspace.ensure",input:{taskSessionId:"task",kind:"git",mode:"main",repoPath:"/repo",baseRef:"HEAD"}},
    {operation:"full.workspace.ensure",input:{taskSessionId:"task",kind:"git",repoPath:"/repo",expectedHead:"HEAD"}},
    {operation:"full.workspace.ensure",input:{taskSessionId:"task",kind:"git",mode:"isolated",repoPath:"/repo",expectedBranch:"main"}},
    {operation:"full.workspace.ensure",input:{taskSessionId:"task",kind:"research",expectedHead:"a".repeat(40)}},
    {operation:"full.workspace.read",input:{taskSessionId:"task",relativePath:".workspace/worktrees/other/src.ts"}},
    {operation:"full.internal.intelligence.run",input:{}},
    {operation:"full.internal.jobs.run",input:{}},
    {operation:"full.internal.verification.assess",input:{}},
    {operation:"full.verification.record",input:{taskSessionId:"task",expectedRevision:1,jobId:"job",outcome:"pass"}},
    {operation:"full.verification.assess",input:{taskSessionId:"task",currentInputs:[]}},
    {operation:"full.diagnostics.snapshot",input:{taskSessionId:"task",accountId:"other"}},
    {operation:"full.task.checkpoint",input:{taskSessionId:"task",expectedRevision:1,facts:{verificationPlan:{}}}},
    {operation:"full.job.start",input:{taskSessionId:"task",idempotencyKey:"job",command:"echo fixture",cwd:"/outside"}},
    {operation:"full.job.cancel",input:{taskSessionId:"task",jobId:"job",event:{state:"cancelled"}}},
    {operation:"full.workspace.edit",input:{taskSessionId:"task",operations:[{op:"create",relativePath:"../escaped",content:"fixture"}]}},
    {operation:"full.workspace.edit",input:{taskSessionId:"task",operations:[{op:"create",relativePath:".git/config",content:"fixture"}]}},
    {operation:"full.intelligence.refresh",input:{taskSessionId:"task",root:"/other"}},
    {operation:"full.intelligence.search",input:{taskSessionId:"task",query:"abc",limit:100}},
    {operation:"full.workspace.read",input:{taskSessionId:"task",relativePath:"../file"}},
    {operation:"full.workspace.read",input:{taskSessionId:"task",relativePath:".git/config"}},
    {operation:"full.workspace.read",input:{taskSessionId:"task",relativePath:"C:/file"}},
    {operation:"full.workspace.read",input:{taskSessionId:"task",relativePath:"NUL.txt"}},
    {operation:"full.session.ensure",input:{intent:"create",idempotencyKey:"new",verifiedBinding:{}}},
    {operation:"full.session.list",input:{principal:owner}},
    {operation:"full.task.checkpoint",input:{taskSessionId:"task",expectedRevision:1,facts:{evidence:[]}}},
    {operation:"full.task.plan",input:{taskSessionId:"task",expectedRevision:1,steps:[{stepId:"one",title:"test",outcomeKind:"observed-job"}]}},
  ]) assert.throws(()=>parseRemoteFullRequest(request));
  const isolated=make("full.workspace.ensure",{taskSessionId:"task",kind:"git",mode:"isolated",repoPath:"/repo"});
  const sharedDefault=make("full.workspace.ensure",{taskSessionId:"task",kind:"git",repoPath:"/repo"});
  assert.equal(sharedDefault.input.mode,"shared");
  assert.equal(sharedDefault.input.sharedPath,"/repo");
  assert.deepEqual(sharedDefault.principal.scopes,["read","write"]);
  assert.equal(isolated.input.mode,"isolated");
  assert.deepEqual(isolated.principal.scopes,["read","write","terminal"]);
  assert.deepEqual(make("full.intelligence.refresh",{taskSessionId:"task"}).principal.scopes,["read","write"]);
  assert.deepEqual(make("full.intelligence.search",{taskSessionId:"task",query:"abc"}).principal.scopes,["read"]);
  assert.deepEqual(make("full.job.start",{taskSessionId:"task",idempotencyKey:"job",command:"echo fixture"}).principal.scopes,["read","write","terminal"]);
  assert.deepEqual(make("full.job.read",{taskSessionId:"task",jobId:"job"}).principal.scopes,["read","terminal"]);
  assert.deepEqual(make("full.workspace.edit",{taskSessionId:"task",operations:[{op:"create",relativePath:"fixture.txt",content:"fixture"}]}).principal.scopes,["read","write"]);
  assert.deepEqual(make("full.verification.record",{taskSessionId:"task",expectedRevision:1,jobId:"job"}).principal.scopes,["read","write"]);
  assert.deepEqual(make("full.verification.assess",{taskSessionId:"task"}).principal.scopes,["read"]);
  assert.deepEqual(make("full.diagnostics.snapshot",{taskSessionId:"task"}).principal.scopes,["read"]);
  const request=make("full.session.ensure",{intent:"create",idempotencyKey:"new"});
  assert.deepEqual(request.principal.scopes,["read","write"]);
  assert.throws(()=>parseAuthorizedFullInvocation({...request,principal:{...request.principal,scopes:["read"]}},agentId));
  assert.throws(()=>parseAuthorizedFullInvocation(request,"other-agent"));
  assert.notEqual(FULL_STARTUP_EXIT_CODE,AGENT_UPGRADE_EXIT_CODE);
  assert.equal(shouldRestartAgent({code:FULL_STARTUP_EXIT_CODE}),false);
  const env={CHAT_RELAY_FULL_BOOTSTRAP:"invalid"};
  assert.throws(()=>takeFullBootstrap(env));
  assert.equal(Object.hasOwn(env,"CHAT_RELAY_FULL_BOOTSTRAP"),false);
  assert.equal(supportedFullNode("24.22.1"),true);
  assert.equal(supportedFullNode("24.16.0"),false);
  assert.equal(supportedFullNode("22.23.4"),true);
  assert.equal(supportedFullNode("25.1.0"),false);
});

test("supervised session provider isolates accounts, applies CAS and preserves durable state after restart",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-remote-session-"));
  const sessionDirectory=fullStateDirectory(root,{relayUrl:"http://localhost:8787",agentId});
  const artifact={artifactId:"a".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),capabilities:["full.host","full.sessions"]};
  let runtime;
  t.after(async()=>{await runtime?.dispose();await fs.rm(root,{recursive:true,force:true});});
  assert.equal(await inspectFullSchema(sessionDirectory),0);
  const boot=()=>startRemoteFull({agentId,bootstrap:{headless:true,artifact,sessionDirectory,coreRunnerId:randomUUID()}});
  runtime=await boot();
  assert.deepEqual(runtime.capabilities,["full.sessions"]);
  const call=async (operation,input,p=owner)=>{
    const result=await runtime.dispatch(make(operation,input,p));
    assert.equal(result.ok,true,JSON.stringify(result));return result.result;
  };
  const input={intent:"create",idempotencyKey:"first",title:"Same title"};
  const first=await call("full.session.ensure",input),id=first.session.taskSessionId;
  assert.equal((await call("full.session.ensure",input)).session.taskSessionId,id);
  assert.equal((await runtime.dispatch(make("full.workspace.ensure",{taskSessionId:id,kind:"research"}))).ok,false);
  const second=await call("full.session.ensure",{...input,idempotencyKey:"second"});
  assert.notEqual(second.session.taskSessionId,id);
  assert.equal((await call("full.session.ensure",{...input,intent:"ensure",idempotencyKey:"ambiguous"})).disposition,"choose-session");
  assert.equal((await call("full.session.list",{limit:1})).items.length,1);
  assert.equal((await call("full.session.list",{},other)).items.length,0);
  assert.equal((await runtime.dispatch(make("full.session.snapshot",{taskSessionId:id},other))).ok,false);
  const checkpoint=await call("full.task.checkpoint",{taskSessionId:id,expectedRevision:1,facts:{summary:"persist me"}});
  const race=await Promise.all(["a","b"].map(summary=>runtime.dispatch(make("full.task.checkpoint",{taskSessionId:id,expectedRevision:checkpoint.revision,facts:{summary}}))));
  assert.equal(race.filter(x=>x.ok).length,1);
  const before=await call("full.session.snapshot",{taskSessionId:id,consumerId:"one"});
  const ack=await call("full.session.acknowledge",{taskSessionId:id,consumerId:"one",cursor:before.cursor,revision:before.session.revision});
  assert.equal(ack.retainedByModel,false);
  const another=await call("full.session.snapshot",{taskSessionId:id,consumerId:"two",cursor:before.cursor});
  assert.equal(another.gap,true);
  const stopped=await runtime.dispose();
  assert.equal(stopped.confirmed,true);assert.equal(stopped.code,0);
  assert.equal(await inspectFullSchema(sessionDirectory),3);
  runtime=await boot();
  const after=await call("full.session.snapshot",{taskSessionId:id,consumerId:"one",cursor:before.cursor});
  assert.equal(after.session.revision,before.session.revision);
  assert.deepEqual(after.session.facts,before.session.facts);
  assert.notEqual(after.cursor.producerEpoch,before.cursor.producerEpoch);
  assert.equal(after.gap,true);
});

test("automatic session survives real Full host and Core binding cache restart without creating a workspace",async t=>{
  const {createAutomaticSessionBinding}=await import("../../agent/auto-session-binding.mjs");
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"relay-auto-session-")));
  const sessionDirectory=path.join(root,"state");
  const artifact={artifactId:"b".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),capabilities:["full.host","full.sessions"]};
  let runtime;
  t.after(async()=>{await runtime?.dispose();await fs.rm(root,{recursive:true,force:true});});
  const boot=()=>startRemoteFull({agentId,bootstrap:{headless:true,artifact,sessionDirectory,coreRunnerId:randomUUID()}});
  runtime=await boot();
  const binder=()=>createAutomaticSessionBinding({agentId,dispatch:p=>runtime.dispatch(p),available:()=>runtime.available});
  let service=binder();
  const context={accountId:owner.accountId,activityId:"act_"+"a".repeat(20)};
  const [one,retry]=await Promise.all([service.resolve(context),service.resolve(context)]);
  assert.ok(one);assert.equal(one,retry);
  const two=await service.resolve({...context,activityId:"act_"+"b".repeat(20)});
  assert.ok(two);assert.notEqual(one,two);
  const before=await runtime.dispatch(make("full.session.snapshot",{taskSessionId:one}));
  assert.equal(before.ok,true);assert.equal(before.result.workspace,null);
  assert.equal((await runtime.dispatch(make("full.session.list",{}))).result.items.length,2);
  assert.equal((await runtime.dispatch(make("full.session.list",{},other))).result.items.length,0);
  await runtime.dispose();runtime=await boot();service=binder();
  assert.equal(await service.resolve(context),one);
  assert.equal((await runtime.dispatch(make("full.session.list",{}))).result.items.length,2);
});
