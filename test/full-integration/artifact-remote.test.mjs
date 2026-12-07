import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FileManager} from "../../agent/file-manager.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const agentId="artifact-fixture",owner={accountId:"artifact-owner",agentId},foreign={accountId:"foreign-owner",agentId};
const artifact={
  artifactId:"e".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),
  capabilities:["full.host","full.sessions","full.workspace.readonly","full.workspace.edit","full.workspace.artifacts","full.intelligence"]
};
function noEffect(response){
  assert.ok(response.ok===false||response.result?.succeeded===0&&response.result?.failed>0,JSON.stringify(response));
}
async function fixture(t,{capabilities=artifact.capabilities}={}){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-artifact-live-")));
  const allowed=path.join(root,"allowed"),documents=path.join(allowed,"Documents output"),outside=path.join(root,"outside");
  let runtime,roots=[allowed];
  t.after(async()=>{await runtime?.dispose();await fs.rm(root,{recursive:true,force:true});});
  await fs.mkdir(documents,{recursive:true});await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,"outside.txt"),"outside must remain intact");
  const scheduler=new CapabilityScheduler({full:true}),files=new FileManager(allowed);
  const boot=async()=>{
    runtime=await startRemoteFull({agentId,bootstrap:{headless:true,artifact:{...artifact,capabilities},sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
      workspaceBroker:{git:new GitWorktreeManager([allowed]),roots:()=>roots,scheduler,files,terminalEnabled:false}});
    return runtime;
  };
  await boot();
  const request=async(operation,input,principal=owner)=>{
    let authorized;
    try{authorized=createAuthorizedFullInvocation({operation,input},principal);}
    catch(error){return {ok:false,error:error.code??error.message};}
    return runtime.dispatch(authorized);
  };
  const call=async(operation,input,principal=owner)=>{
    const response=await request(operation,input,principal);
    assert.equal(response.ok,true,JSON.stringify(response));return response.result;
  };
  const create=async title=>(await call("full.session.ensure",{intent:"create",idempotencyKey:randomUUID(),title})).session;
  const ensure=async(taskSessionId,artifactRoot=documents)=>call("full.workspace.ensure",{taskSessionId,kind:"artifact",artifactRoot});
  return {root,allowed,documents,outside,scheduler,request,call,create,ensure,boot,
    revoke(){roots=[];},get runtime(){return runtime;},
    async restart(){const oldEpoch=runtime.host.ownerEpoch;const stopped=await runtime.dispose();assert.equal(stopped.confirmed,true);await boot();assert.notEqual(runtime.host.ownerEpoch,oldEpoch);}
  };
}

test("REL49 artifact: actual Core/host creates, edits and resumes owned documents without terminal permission",{timeout:30000},async t=>{
  const f=await fixture(t),session=await f.create("Document output"),id=session.taskSessionId;
  const authorized=createAuthorizedFullInvocation({operation:"full.workspace.ensure",input:{taskSessionId:id,kind:"artifact",artifactRoot:f.documents}},owner);
  assert.deepEqual(authorized.principal.scopes,["read","write"]);
  assert.equal(authorized.input.mode,"isolated");
  assert.ok(f.runtime.capabilities.includes("full.workspace.artifacts"));
  assert.equal(f.runtime.capabilities.includes("full.jobs"),false);
  noEffect(await f.runtime.dispatch({...authorized,principal:{...authorized.principal,scopes:["read"]}}));
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:id})).workspace,null);
  const created=await f.ensure(id);
  assert.equal(created.binding.workspaceKind,"artifact");assert.equal(created.binding.mode,"isolated");
  assert.equal(created.binding.state,"ready");assert.equal(created.readOnly,false);
  assert.equal(created.binding.rootRef,undefined,"public metadata must not expose private local paths");
  const directory=path.join(f.documents,created.binding.workspaceId);
  const marker=JSON.parse(await fs.readFile(path.join(directory,".relay-workspace-owner.json"),"utf8"));
  assert.deepEqual(marker,{workspaceId:created.binding.workspaceId,taskSessionId:id});
  assert.equal((await fs.readdir(f.documents)).filter(name=>name.startsWith("ws-")).length,1);
  await assert.rejects(fs.stat(path.join(directory,".git")),{code:"ENOENT"});
  const write=await f.call("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"notes.md",content:"# Draft\nOwned output.\n"}]});
  assert.equal(write.succeeded,1);
  const read=await f.call("full.workspace.read",{taskSessionId:id,relativePath:"notes.md"});
  assert.equal(read.content,"# Draft\nOwned output.\n");
  const edited=await f.call("full.workspace.edit",{taskSessionId:id,operations:[{op:"edit",relativePath:"notes.md",
    edits:[{oldText:"Draft",newText:"Reviewed",expectedReplacements:1}]}]});
  assert.equal(edited.succeeded,1);
  const expected="# Reviewed\nOwned output.\n";
  assert.equal(await fs.readFile(path.join(directory,"notes.md"),"utf8"),expected);
  const context=await f.call("full.intelligence.context",{taskSessionId:id,consumerId:"document-chat"});
  assert.equal(context.freshness,"session-metadata","non-code context must not invent an indexed code workspace");
  const acknowledged=await f.call("full.intelligence.acknowledge",{taskSessionId:id,consumerId:"document-chat",deliveryId:context.pack.deliveryId});
  assert.equal(acknowledged.retainedByModel,false);

  for(const [operation,input] of [
    ["full.session.snapshot",{taskSessionId:id}],
    ["full.workspace.ensure",{taskSessionId:id,kind:"artifact",artifactRoot:f.documents}],
    ["full.workspace.read",{taskSessionId:id,relativePath:"notes.md"}],
    ["full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"foreign.txt",content:"denied"}]}]
  ])noEffect(await f.request(operation,input,foreign));
  await assert.rejects(fs.stat(path.join(directory,"foreign.txt")),{code:"ENOENT"});
  assert.equal(await fs.readFile(path.join(directory,"notes.md"),"utf8"),expected);

  await f.restart();
  const resumedSession=await f.call("full.session.ensure",{intent:"resume",taskSessionId:id,idempotencyKey:"resume-document"});
  assert.equal(resumedSession.session.taskSessionId,id);
  const resumed=await f.ensure(id);
  assert.equal(resumed.binding.workspaceId,created.binding.workspaceId);assert.equal(resumed.resumed,true);
  assert.equal((await f.call("full.workspace.read",{taskSessionId:id,relativePath:"notes.md"})).content,expected);
  assert.equal((await fs.readdir(f.documents)).filter(name=>name.startsWith("ws-")).length,1);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  t.diagnostic(JSON.stringify({scope:"actual Core dispatcher/FileManager/SQLite, no terminal",artifactWorkspace:created.binding.workspaceId,createdReadEditedResumed:true,crossAccountDenied:true}));
});

test("REL49 artifact: actual paths, ownership marker and current allowed roots fence aliases and escapes",{timeout:30000},async t=>{
  const f=await fixture(t),session=await f.create("Path boundary"),id=session.taskSessionId,created=await f.ensure(id);
  const directory=path.join(f.documents,created.binding.workspaceId),markerPath=path.join(directory,".relay-workspace-owner.json");
  const marker=await fs.readFile(markerPath,"utf8");
  await f.call("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"own.txt",content:"owned"}]});

  for(const relativePath of ["../escape.txt",".relay-workspace-owner.json"]){
    noEffect(await f.request("full.workspace.read",{taskSessionId:id,relativePath}));
    noEffect(await f.request("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath,content:"denied"}]}));
  }
  assert.equal(await fs.readFile(markerPath,"utf8"),marker);
  await assert.rejects(fs.stat(path.join(f.documents,"escape.txt")),{code:"ENOENT"});

  const linkType=process.platform==="win32"?"junction":"dir";
  await fs.symlink(f.outside,path.join(directory,"linked"),linkType);
  noEffect(await f.request("full.workspace.read",{taskSessionId:id,relativePath:"linked/outside.txt"}));
  noEffect(await f.request("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"linked/escaped.txt",content:"denied"}]}));
  assert.equal(await fs.readFile(path.join(f.outside,"outside.txt"),"utf8"),"outside must remain intact");
  await assert.rejects(fs.stat(path.join(f.outside,"escaped.txt")),{code:"ENOENT"});

  const alias=path.join(f.allowed,"alias");
  await fs.symlink(f.documents,alias,linkType);
  await fs.mkdir(path.join(f.documents,"nested"));
  const nestedOwned=path.join(directory,"nested-owned");await fs.mkdir(nestedOwned);
  for(const artifactRoot of [alias,path.join(alias,"nested"),nestedOwned,f.outside]){
    const other=await f.create("Rejected root");
    noEffect(await f.request("full.workspace.ensure",{taskSessionId:other.taskSessionId,kind:"artifact",artifactRoot}));
    assert.equal((await f.call("full.session.snapshot",{taskSessionId:other.taskSessionId})).workspace,null);
  }

  // A deterministic workspace directory with unrelated data must never be
  // adopted merely because its name matches the planned durable identity.
  const unowned=await f.create("Unowned collision");
  const unownedId="ws-"+createHash("sha256").update(JSON.stringify([owner.accountId,agentId,unowned.taskSessionId])).digest("hex").slice(0,32);
  const unownedPath=path.join(f.documents,unownedId);
  await fs.mkdir(unownedPath);await fs.writeFile(path.join(unownedPath,"foreign.txt"),"preserve unrelated content");
  noEffect(await f.request("full.workspace.ensure",{taskSessionId:unowned.taskSessionId,kind:"artifact",artifactRoot:f.documents}));
  assert.equal(await fs.readFile(path.join(unownedPath,"foreign.txt"),"utf8"),"preserve unrelated content");
  await assert.rejects(fs.stat(path.join(unownedPath,".relay-workspace-owner.json")),{code:"ENOENT"});

  await fs.writeFile(markerPath,JSON.stringify({workspaceId:created.binding.workspaceId,taskSessionId:unowned.taskSessionId}));
  noEffect(await f.request("full.workspace.read",{taskSessionId:id,relativePath:"own.txt"}));
  noEffect(await f.request("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"wrong-marker.txt",content:"denied"}]}));
  await assert.rejects(fs.stat(path.join(directory,"wrong-marker.txt")),{code:"ENOENT"});
  await fs.writeFile(markerPath,marker);
  assert.equal((await f.call("full.workspace.read",{taskSessionId:id,relativePath:"own.txt"})).content,"owned");

  f.revoke();
  noEffect(await f.request("full.workspace.read",{taskSessionId:id,relativePath:"own.txt"}));
  noEffect(await f.request("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"revoked.txt",content:"denied"}]}));
  await assert.rejects(fs.stat(path.join(directory,"revoked.txt")),{code:"ENOENT"});
  assert.equal(await fs.readFile(path.join(directory,"own.txt"),"utf8"),"owned");
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:id})).workspace.workspaceId,created.binding.workspaceId);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  t.diagnostic(JSON.stringify({scope:"actual local files/junctions and current Core root grants",traversalDenied:true,nestedAliasDenied:true,
    rootAliasDenied:true,markerTamperDenied:true,unownedCollisionPreserved:true,revokedRootDenied:true}));
});

test("REL49 artifact: older verified manifests keep artifact creation unavailable without disabling existing non-code sessions",{timeout:20000},async t=>{
  const f=await fixture(t,{capabilities:artifact.capabilities.filter(value=>value!=="full.workspace.artifacts")});
  assert.equal(f.runtime.capabilities.includes("full.workspace.artifacts"),false);
  const session=await f.create("Old manifest"),id=session.taskSessionId;
  noEffect(await f.request("full.workspace.ensure",{taskSessionId:id,kind:"artifact",artifactRoot:f.documents}));
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:id})).workspace,null);
  assert.deepEqual(await fs.readdir(f.documents),[]);
  const research=await f.call("full.workspace.ensure",{taskSessionId:id,kind:"research"});
  assert.equal(research.binding.workspaceKind,"research");assert.equal(research.binding.mode,"none");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});
