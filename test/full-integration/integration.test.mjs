import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {canonicalFileResource} from "../../agent/full-resources.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createWorkspaceService} from "../../packages/full-runtime/src/workspaces/service.mjs";
import {createLocalIntelligence} from "../../packages/full-runtime/src/integration/local-intelligence.mjs";
import {planVerification} from "../../packages/full-runtime/src/verification/index.mjs";

const principal={accountId:"account",agentId:"agent",scopes:["read","write","terminal"]};
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true});
test("local P0: actual worktree, Core admission, AST, context handoff, durable revision, impact and evidence across restart",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-integrated-")),repo=path.join(root,"repo"),directory=path.join(root,"state");
  await fs.mkdir(repo);git(repo,"init","-b","main");git(repo,"config","user.email","test@example.test");git(repo,"config","user.name","Relay test");
  await fs.writeFile(path.join(repo,".gitignore"),".workspace/\n");
  await fs.writeFile(path.join(repo,"value.ts"),"export const value=1;\n");
  await fs.writeFile(path.join(repo,"value.test.ts"),"import {value} from './value';\n");
  git(repo,"add",".");git(repo,"commit","-m","initial");
  let store=openSessionStore({directory,ownerEpoch:"epoch-1"}),local;
  const scheduler=new CapabilityScheduler({full:true});
  t.after(async()=>{await local?.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const canonicalRoot=await fs.realpath(root);
  const checkTarget=async target=>{const relative=path.relative(canonicalRoot,path.resolve(target));return relative===""||(!relative.startsWith(".."+path.sep)&&relative!==".."&&!path.isAbsolute(relative));};
  const key=target=>canonicalFileResource(target,{checkTarget});
  const taskSessionId=store.ensure({principal,intent:"create",idempotencyKey:"task",projectKey:"project"}).session.taskSessionId;
  const scope={principal,taskSessionId};
  const service=createWorkspaceService({store,git:new GitWorktreeManager([repo]),ownerEpoch:store.ownerEpoch,canonicalKey:key,
    admit:(request,work)=>scheduler.runFull("fs.write",work,request)});
  const {binding}=await service.ensure({...scope,attemptId:"provision",repoPath:repo});
  assert.equal(binding.mode,"isolated");
  const authority={...scope,workspaceId:binding.workspaceId};
  const make=()=>createLocalIntelligence({...scope,store,checkTarget,admit:async(request,work)=>scheduler.runFull("fs.read",work,{
    owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:store.ownerEpoch,
    attemptId:randomUUID(),claims:[{key:await key(binding.rootRef),mode:"read"}],priority:"background",dependenciesReady:true,signal:request.signal
  })});
  local=await make();
  assert.equal((await local.refresh()).published,true);
  const base=local.capture();
  assert.equal(base.files.revision.generation,1);
  assert.equal(local.lookup("value").results.length>=1,true);
  assert.equal(base.graph.edges.some(e=>e.to==="value.ts"),true);
  assert.throws(()=>store.readWorkspaceRevision({...authority,principal:{...principal,accountId:"other"}}),/unauthorized/);
  assert.throws(()=>store.publishWorkspaceRevision({...authority,expectedGeneration:0,revision:base.files.revision}),/revision_conflict/);
  local.checkpoint({expectedRevision:local.task().session.revision,facts:{requirements:["Preserve main"],changedFiles:["value.ts"]}});
  const first=await local.compose({consumerId:"chat-a",query:"value"});
  assert.equal(first.mode,"full");assert.ok(first.items.some(i=>i.kind==="symbol"));
  const ack=await local.acknowledge({consumerId:"chat-a",deliveryId:first.deliveryId});
  assert.equal((await local.compose({consumerId:"chat-b",query:"value",cursor:ack.cursor})).mode,"full");
  const check={checkId:"unit",title:"Real exit",kind:"automated",requirementIds:["r1"],mandatory:true,actionRef:"test.value"};
  const plan=planVerification({requirements:[{requirementId:"r1",title:"Value"}],mandatoryChecks:[check]});
  const jobId="fixture-job",attemptId="fixture-attempt",ownerEpoch=store.ownerEpoch;
  const inputs=[{key:"value.ts",fingerprint:base.files.files.find(f=>f.path==="value.ts").fingerprint}];
  store.registerJob({...scope,jobId,attemptId,ownerEpoch});
  // Actual process result from a fixed trusted fixture; this does not test live Worker job routing.
  execFileSync(process.execPath,["--input-type=module","-e","if(1+1!==2)process.exit(1)"],{cwd:binding.rootRef,windowsHide:true});
  store.recordJobEvent({...scope,jobId,event:{jobId,attemptId,ownerEpoch,sequence:1,state:"exited",exitCode:0}});
  await local.recordJob({expectedRevision:local.task().session.revision,check,jobId,attemptId,ownerEpoch,revision:base.files.revision,
    metadata:{method:"automated",source:"trusted:integration-fixture",action:"fixed-node-check",environment:"fixture",inputs,requirementIds:[]}});
  assert.equal(local.assess({plan,currentInputs:inputs,environment:"fixture"}).checks[0].status,"pass");
  local.markDirty(["value.ts"]);
  assert.notEqual(local.assess({plan,currentInputs:inputs,environment:"fixture"}).checks[0].status,"pass");
  await local.close();local=null;store.close();
  store=openSessionStore({directory,ownerEpoch:"epoch-2"});
  assert.deepEqual(store.readWorkspaceRevision(authority),base.files.revision);
  local=await make();
  await fs.writeFile(path.join(binding.rootRef,"value.ts"),"export const value=2;\n");
  assert.equal((await local.refresh()).published,true);
  const after=local.capture();
  assert.equal(after.files.revision.generation,2);
  assert.equal(after.files.revision.workspaceId,base.files.revision.workspaceId);
  const impact=local.impact(base);
  assert.ok(impact.changes.some(c=>c.path==="value.ts"));
  assert.equal(await fs.readFile(path.join(repo,"value.ts"),"utf8"),"export const value=1;\n");
  const updated=[{key:"value.ts",fingerprint:after.files.files.find(f=>f.path==="value.ts").fingerprint}];
  assert.equal(local.assess({plan,currentInputs:updated,environment:"fixture"}).checks[0].status,"stale");
  assert.equal((await local.compose({consumerId:"chat-c",query:"value"})).mode,"full");
  assert.equal(scheduler.snapshot().fullResources.active,0);
});
