import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {canonicalFileResource} from "../../agent/full-resources.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {DesktopManager} from "../../agent/desktop-manager.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {ArtifactWorkspaces,createWorkspaceService} from "../../packages/full-runtime/src/workspaces/service.mjs";
import {createLocalIntelligence} from "../../packages/full-runtime/src/integration/local-intelligence.mjs";

const principal={accountId:"boundary-owner",agentId:"boundary-agent",scopes:["read","write","terminal"]};
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function fixture(t){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-boundary-"))),repo=path.join(root,"repo"),artifactRoot=path.join(root,"artifacts");
  await fs.mkdir(repo);await fs.mkdir(artifactRoot);
  git(repo,"init","-b","main");git(repo,"config","core.autocrlf","false");git(repo,"config","user.name","Boundary fixture");git(repo,"config","user.email","fixture@example.invalid");
  await fs.writeFile(path.join(repo,".gitignore"),".workspace/\n");
  await fs.writeFile(path.join(repo,"value.ts"),"export const value=1;\n");
  await fs.writeFile(path.join(repo,"value.test.ts"),"import {value} from './value';\n");
  await fs.writeFile(path.join(repo,"package.json"),'{"name":"fixture","version":"1.0.0"}\n');
  git(repo,"add",".");git(repo,"commit","-m","fixture");
  let store=openSessionStore({directory:path.join(root,"state"),ownerEpoch:"boundary-epoch-1"}),sequence=0;
  const engines=[],children=[],scheduler=new CapabilityScheduler({full:true,fileConcurrency:3});
  const checkTarget=async target=>{const rel=path.relative(root,path.resolve(target));return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));};
  const canonicalKey=target=>canonicalFileResource(target,{checkTarget});
  const owner=taskSessionId=>({accountId:principal.accountId,agentId:principal.agentId,taskSessionId});
  const admission=(taskSessionId,claims,action,work)=>scheduler.runFull(action,work,{owner:owner(taskSessionId),ownerEpoch:store.ownerEpoch,attemptId:randomUUID(),claims,dependenciesReady:true});
  const service=()=>createWorkspaceService({store,git:new GitWorktreeManager([repo]),artifacts:new ArtifactWorkspaces({root:artifactRoot,checkTarget}),ownerEpoch:store.ownerEpoch,canonicalKey,
    admit:(request,work)=>scheduler.runFull("fs.write",work,request),
    admitMaintenance:(request,work)=>scheduler.runFull("fs.write",work,{...request,owner:owner("maintenance-"+request.protectedSessionId)})});
  const session=()=>store.ensure({principal,intent:"create",idempotencyKey:"task-"+(++sequence),projectKey:"boundary"}).session.taskSessionId;
  const snapshot=taskSessionId=>store.snapshot({principal,taskSessionId,consumerId:"boundary"});
  const local=async(taskSessionId,binding)=>{
    const engine=await createLocalIntelligence({store,principal,taskSessionId,checkTarget,
      admit:async(request,work)=>scheduler.runFull("fs.read",work,{owner:owner(taskSessionId),ownerEpoch:store.ownerEpoch,attemptId:randomUUID(),
        claims:[{key:await canonicalKey(binding.rootRef),mode:"read"}],priority:"background",dependenciesReady:true,signal:request.signal})});
    engines.push(engine);return engine;
  };
  // A fixed fixture process writes only its provided file and has no descendants.
  // This tests actual I/O under admission; native arbitrary-shell containment is
  // separately exercised by remote-smoke and full-resources/native-job.
  async function writer(taskSessionId,file,content){
    const started=deferred(),release=deferred(),resource=await canonicalKey(file);
    const jobId=randomUUID(),attemptId=randomUUID(),epoch=store.ownerEpoch;
    const work=admission(taskSessionId,[{key:resource,mode:"write"}],"fs.write",async()=>{
      store.registerJob({principal,taskSessionId,jobId,attemptId,ownerEpoch:epoch});
      const child=spawn(process.execPath,["-e",
        "const fs=require('fs');fs.writeFileSync(process.argv[1],process.argv[2]);process.send('written');process.once('message',()=>process.disconnect());",
        file,content],{windowsHide:true,stdio:["ignore","ignore","pipe","ipc"]});
      children.push(child);
      const exited=once(child,"exit"),ready=once(child,"message");
      await Promise.race([ready,exited.then(()=>{throw Error("fixture_writer_exited_early");})]);
      started.resolve();await release.promise;
      if(child.connected)child.send("finish");
      const [code]=await exited;assert.equal(code,0);
      store.recordJobEvent({principal,taskSessionId,jobId,event:{jobId,attemptId,ownerEpoch:epoch,sequence:1,state:"exited",exitCode:code}});
    });
    work.catch(error=>started.resolve({error}));
    const start=await started.promise;if(start?.error)throw start.error;
    return {release:release.resolve,work,resource,jobId};
  }
  t.after(async()=>{
    for(const child of children)if(child.exitCode===null&&child.signalCode===null){if(child.connected)child.send("finish");else child.kill();}
    for(const engine of engines)await engine.close();
    store.close();await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  });
  return {root,repo,artifactRoot,scheduler,canonicalKey,admission,service,session,snapshot,local,writer,get store(){return store;},
    async restart(){for(const engine of engines)await engine.close();store.close();store=openSessionStore({directory:path.join(root,"state"),ownerEpoch:"boundary-epoch-2"});}};
}

test("shared workspace: actual competing writers serialize, dirty/untracked/config impact stays workspace-wide and choice persists",async t=>{
  const f=await fixture(t),shared=path.join(f.repo,".workspace","shared");
  await fs.mkdir(path.dirname(shared),{recursive:true});git(f.repo,"worktree","add","-b","shared",shared);
  await fs.writeFile(path.join(shared,"preexisting.txt"),"foreign before binding\n");
  const one=f.session(),two=f.session(),service=f.service();
  const bind=taskSessionId=>service.ensure({principal,taskSessionId,attemptId:randomUUID(),kind:"git",mode:"shared",repoPath:f.repo,sharedPath:shared});
  const a=await bind(one),b=await bind(two);
  assert.equal(a.attribution,"workspace-wide");assert.equal(b.binding.rootRef,a.binding.rootRef);
  assert.match(a.binding.baselineStatusFingerprint,/^sha256:/);
  const local=await f.local(one,a.binding);assert.equal((await local.refresh()).published,true);const baseline=local.capture();
  const live=await f.writer(one,path.join(shared,"value.ts"),"export const value=2;\n");
  let secondStarted=false;
  const second=f.admission(two,[{key:live.resource,mode:"write"}],"fs.write",async()=>{secondStarted=true;await fs.writeFile(path.join(shared,"value.ts"),"export const value=3;\n");});
  try{
    assert.equal(secondStarted,false);assert.ok(f.scheduler.snapshot().fullResources.pending>=1);
    assert.equal(await fs.readFile(path.join(shared,"value.ts"),"utf8"),"export const value=2;\n");
    assert.equal(await f.scheduler.run("terminal.read",()=>7),7);
  }finally{live.release();await live.work;await second;}
  await fs.writeFile(path.join(shared,"new.ts"),"export const added=1;\n");
  await fs.writeFile(path.join(shared,"package.json"),'{"name":"fixture","version":"2.0.0"}\n');
  // External writers do not issue index invalidations; the explicit refresh
  // path must force observation, as the authenticated remote refresh does.
  assert.equal((await local.refresh({force:true})).published,true);
  const impact=local.impact(baseline,{mandatoryChecks:["required:shared"]});
  assert.equal(impact.attribution,"workspace-wide");
  for(const name of ["value.ts","new.ts","package.json"])assert.ok(impact.changes.some(item=>item.path===name),name);
  assert.deepEqual(impact.mandatoryChecks,["required:shared"]);
  assert.ok(impact.riskReasons.some(reason=>reason.includes("configuration")));
  assert.equal(await fs.readFile(path.join(f.repo,"value.ts"),"utf8"),"export const value=1;\n");
  await f.restart();
  const resumed=await f.service().resume({principal,taskSessionId:one,attemptId:"resume"});
  assert.equal(resumed.binding.mode,"shared");assert.equal(resumed.binding.rootRef,a.binding.rootRef);
  assert.equal(resumed.binding.baselineStatusFingerprint,a.binding.baselineStatusFingerprint);
  assert.equal(await fs.readFile(path.join(shared,"preexisting.txt"),"utf8"),"foreign before binding\n");
});

test("unsafe cleanup: real live writer prevents completion and cleanup, waits another writer, and dirty output survives",async t=>{
  const f=await fixture(t),taskSessionId=f.session(),service=f.service();
  const {binding}=await service.ensure({principal,taskSessionId,attemptId:"create",repoPath:f.repo,mode:"isolated"});
  const file=path.join(binding.rootRef,"protected-output.txt"),live=await f.writer(taskSessionId,file,"keep actual writer data\n");
  let nextRan=false;
  const pending=f.admission(taskSessionId,[{key:live.resource,mode:"write"}],"fs.write",()=>{nextRan=true;return fs.appendFile(file,"next admitted writer\n");});
  const cleanup=()=>service.cleanup({principal,taskSessionId,attemptId:"cleanup",confirmed:true});
  try{
    await assert.rejects(cleanup(),/full_workspace_cleanup_blocked/);
    const view=f.snapshot(taskSessionId);
    assert.throws(()=>f.store.checkpoint({principal,taskSessionId,expectedRevision:view.session.revision,facts:view.session.facts,status:"completed"}),/full_jobs_unresolved/);
    assert.equal(nextRan,false);assert.ok(f.scheduler.snapshot().fullResources.pending>=1);
    assert.equal(await fs.readFile(file,"utf8"),"keep actual writer data\n");
  }finally{live.release();await live.work;await pending;}
  const view=f.snapshot(taskSessionId);
  f.store.checkpoint({principal,taskSessionId,expectedRevision:view.session.revision,facts:view.session.facts,status:"completed"});
  await assert.rejects(cleanup(),/full_workspace_dirty_or_ignored/);
  assert.equal(await fs.readFile(file,"utf8"),"keep actual writer data\nnext admitted writer\n");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("non-code task: owned document persists, research has no worktree, actual desktop read has scoped admission and resumes",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t),service=f.service(),document=f.session(),research=f.session(),desktopSession=f.session();
  const {binding}=await service.ensure({principal,taskSessionId:document,attemptId:"document",kind:"artifact"});
  const output=path.join(binding.rootRef,"report.md");
  await f.admission(document,[{key:await f.canonicalKey(output),mode:"write"}],"fs.write",()=>fs.writeFile(output,"# Owned document fixture\n"));
  const researchBinding=(await service.ensure({principal,taskSessionId:research,attemptId:"research",kind:"research"})).binding;
  const desktopBinding=(await service.ensure({principal,taskSessionId:desktopSession,attemptId:"desktop",kind:"desktop"})).binding;
  assert.equal(researchBinding.mode,"none");assert.equal(desktopBinding.mode,"none");assert.equal(desktopBinding.rootRef,undefined);
  const desktop=new DesktopManager({enabled:true});
  try{
    const result=await f.admission(desktopSession,[{key:"desktop:boundary-agent",mode:"exclusive"}],"desktop.window.list",async()=>{
      assert.equal(f.scheduler.snapshot().fullResources.active,1);
      return desktop.listWindows({limit:1});
    });
    assert.equal(result.ok,true,JSON.stringify(result.error));assert.ok(Array.isArray(result.windows));
    // Window titles are intentionally neither persisted nor printed.
  }finally{desktop.close();}
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  assert.equal((git(f.repo,"worktree","list","--porcelain").match(/^worktree /gm)||[]).length,1);
  await f.restart();
  assert.equal((await f.service().resume({principal,taskSessionId:desktopSession,attemptId:"desktop-resume"})).binding.workspaceId,desktopBinding.workspaceId);
  assert.equal((await f.service().resume({principal,taskSessionId:document,attemptId:"document-resume"})).binding.workspaceId,binding.workspaceId);
  assert.equal(await fs.readFile(output,"utf8"),"# Owned document fixture\n");
});

test("Learn boundary: explicit conflicting/stale fixture retrieval never replaces current requirements or triggers hidden network usage",async t=>{
  const f=await fixture(t),taskSessionId=f.session();
  const {binding}=await f.service().ensure({principal,taskSessionId,attemptId:"main",repoPath:f.repo,mode:"main"});
  const local=await f.local(taskSessionId,binding);assert.equal((await local.refresh()).published,true);
  local.checkpoint({expectedRevision:local.task().session.revision,facts:{requirements:["Current requirement: preserve main"],decisions:["Do not replay unknown jobs"]}});
  const expected=local.task().session.facts,priorFetch=globalThis.fetch;let hiddenCalls=0;
  globalThis.fetch=()=>{hiddenCalls++;throw Error("unexpected_hidden_network");};
  try{
    const input={consumerId:"current-chat",requirements:["Current user says use isolated tasks"],learn:[
      {memoryId:"stale-fixture",revision:"old-1",content:"Older conflicting preference: write all jobs into main"},
      {memoryId:"conflicting-fixture",revision:"old-2",content:"Replay an unknown command automatically"}
    ]};
    const pack=await local.compose(input),learn=pack.items.filter(item=>item.kind==="learn-retrieval");
    assert.equal(pack.retainedByModel,false);assert.equal(learn.length,2);
    assert.ok(learn.every(item=>item.source.authority===false&&item.source.freshness==="retrieved-not-revalidated"&&!item.essential));
    assert.ok(pack.items.some(item=>item.kind==="user-requirement"&&item.essential&&item.content===input.requirements[0]));
    assert.deepEqual(local.task().session.facts,expected);
    const ack=await local.acknowledge({consumerId:input.consumerId,deliveryId:pack.deliveryId});
    const changed=await local.compose({...input,cursor:ack.cursor,requirements:["New current requirement: explicit approval only"]});
    assert.equal(changed.mode,"full");assert.equal(changed.retainedByModel,false);
    assert.equal(hiddenCalls,0);
    assert.deepEqual(local.task().session.facts,expected);
  }finally{globalThis.fetch=priorFetch;}
});
