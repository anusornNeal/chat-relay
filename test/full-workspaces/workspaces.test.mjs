import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {execFileSync} from "node:child_process";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {ArtifactWorkspaces,createWorkspaceService} from "../../packages/full-runtime/src/workspaces/service.mjs";

const principal={accountId:"account",agentId:"agent",scopes:["read","write","terminal"]};
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
async function fixture(t){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-workspaces-")));
  const repo=path.join(root,"repo"),artifactRoot=path.join(root,"artifacts");
  await fs.mkdir(repo);await fs.mkdir(artifactRoot);
  git(repo,"init","-b","main");git(repo,"config","user.email","test@example.test");git(repo,"config","user.name","Relay test");
  await fs.writeFile(path.join(repo,".gitignore"),".workspace/\nignored.txt\n");
  await fs.writeFile(path.join(repo,"tracked.txt"),"base");
  git(repo,"add",".");git(repo,"commit","-m","initial");
  let store=openSessionStore({directory:path.join(root,"state"),ownerEpoch:"owner-1"});
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const manager=new GitWorktreeManager([repo]);
  const calls=[];
  const service=()=>createWorkspaceService({store,git:manager,artifacts:new ArtifactWorkspaces({root:artifactRoot,checkTarget:async target=>path.dirname(target)===await fs.realpath(artifactRoot)}),ownerEpoch:store.ownerEpoch,canonicalKey:async target=>"file:"+path.resolve(target).toLowerCase(),
    admit:async(request,work)=>{calls.push(request);return work();},
    admitMaintenance:async(request,work)=>{calls.push(request);return work();}});
  let i=0;
  const make=()=>store.ensure({principal,intent:"create",idempotencyKey:"create-"+(++i)}).session.taskSessionId;
  const snapshot=taskSessionId=>store.snapshot({principal,taskSessionId,consumerId:"fixture"});
  const finish=taskSessionId=>{const v=snapshot(taskSessionId);return store.checkpoint({principal,taskSessionId,expectedRevision:v.session.revision,facts:v.session.facts,status:"completed"});};
  return {root,repo,manager,service,make,snapshot,finish,calls,get store(){return store;},restart(){store.close();store=openSessionStore({directory:path.join(root,"state"),ownerEpoch:"owner-2"});}};
}
test("isolated tasks preserve dirty main and each other, including restart and resume",async t=>{
  const f=await fixture(t),one=f.make(),two=f.make();
  await fs.writeFile(path.join(f.repo,"tracked.txt"),"dirty main");
  const s=f.service();
  const a=await s.ensure({principal,taskSessionId:one,attemptId:"a1",repoPath:f.repo,mode:"isolated"});
  const b=await s.ensure({principal,taskSessionId:two,attemptId:"a2",repoPath:f.repo,mode:"isolated"});
  assert.notEqual(a.binding.rootRef,b.binding.rootRef);
  assert.notEqual(a.binding.branch,b.binding.branch);
  assert.equal(await fs.readFile(path.join(a.binding.rootRef,"tracked.txt"),"utf8"),"base");
  await fs.writeFile(path.join(a.binding.rootRef,"tracked.txt"),"task one");
  await fs.writeFile(path.join(a.binding.rootRef,"untracked.txt"),"keep");
  f.restart();
  const again=await f.service().resume({principal,taskSessionId:one,attemptId:"a3"});
  assert.equal(again.resumed,true);assert.equal(again.binding.rootRef,a.binding.rootRef);
  assert.equal(await fs.readFile(path.join(again.binding.rootRef,"untracked.txt"),"utf8"),"keep");
  assert.equal(await fs.readFile(path.join(b.binding.rootRef,"tracked.txt"),"utf8"),"base");
  assert.equal(await fs.readFile(path.join(f.repo,"tracked.txt"),"utf8"),"dirty main");
  assert.ok(f.calls.every(c=>c.claims.some(x=>x.key.startsWith("workspace:"))));
});
test("explicit main and named shared retain baseline and cannot silently replace an existing binding",async t=>{
  const f=await fixture(t),s=f.service(),one=f.make(),two=f.make();
  // Keep the shared worktree inside the allowed repository root.
  const allowedShared=path.join(f.repo,".workspace","shared");
  await fs.mkdir(path.dirname(allowedShared),{recursive:true});git(f.repo,"worktree","add","-b","shared",allowedShared);
  await fs.writeFile(path.join(f.repo,"tracked.txt"),"foreign");
  const main=await s.ensure({principal,taskSessionId:one,attemptId:"one",repoPath:f.repo,mode:"main"});
  const other=await s.ensure({principal,taskSessionId:two,attemptId:"two",repoPath:f.repo,mode:"shared",sharedPath:allowedShared});
  assert.equal(main.attribution,"workspace-wide");assert.equal(other.binding.branch,"shared");
  assert.match(main.binding.baselineStatusFingerprint,/^sha256:/);
  await assert.rejects(s.ensure({principal,taskSessionId:one,attemptId:"three",mode:"isolated"}),/full_workspace_mode_conflict/);
  assert.equal(await fs.readFile(path.join(f.repo,"tracked.txt"),"utf8"),"foreign");
  assert.ok(f.calls.some(c=>c.claims.some(x=>x.mode==="write")));
});
test("pending intent reconciles an interrupted branch creation without duplicate branch",async t=>{
  const f=await fixture(t),taskSessionId=f.make();
  const crypto=await import("node:crypto");
  const workspaceId="ws-"+crypto.createHash("sha256").update(JSON.stringify([principal.accountId,principal.agentId,taskSessionId])).digest("hex").slice(0,32);
  const plan=await f.manager.planOwned(f.repo,{workspaceId});
  const binding={...plan,workspaceId,taskSessionId,workspaceKind:"git",mode:"isolated",state:"pending"};
  f.store.setWorkspace({principal,taskSessionId,expectedRevision:1,binding});
  git(f.repo,"branch",plan.branch,plan.baseCommit);
  f.restart();
  const r=await f.service().resume({principal,taskSessionId,attemptId:"retry"});
  assert.equal(r.binding.state,"ready");assert.equal(r.binding.branch,plan.branch);
  assert.equal(f.snapshot(taskSessionId).workspace.state,"ready");
  assert.equal((git(f.repo,"worktree","list","--porcelain").match(/branch refs\/heads\/relay-full\//g)||[]).length,1);
});
test("non-code isolation uses owned artifact directory or no worktree; no forced git",async t=>{
  const f=await fixture(t),s=f.service();
  for(const kind of ["research","desktop","read-only","artifact"]){
    const taskSessionId=f.make();
    const result=await s.ensure({principal,taskSessionId,attemptId:"create",kind});
    const resumed=await s.ensure({principal,taskSessionId,attemptId:"resume"});
    assert.equal(result.binding.workspaceKind,kind);assert.equal(resumed.binding.workspaceId,result.binding.workspaceId);
    if(kind==="artifact"){assert.ok((await fs.stat(result.binding.rootRef)).isDirectory());}
    else{assert.equal(result.binding.mode,"none");assert.equal(result.binding.rootRef,undefined);}
  }
  assert.equal(git(f.repo,"worktree","list","--porcelain").match(/^worktree /gm).length,1);
});
test("cleanup rejects active, dirty, ignored or unmerged work; succeeds only after explicit clean integration",async t=>{
  const f=await fixture(t),s=f.service(),taskSessionId=f.make();
  const r=await s.ensure({principal,taskSessionId,attemptId:"create",repoPath:f.repo,mode:"isolated"});
  const dir=r.binding.rootRef,cleanup=()=>s.cleanup({principal,taskSessionId,attemptId:"cleanup",confirmed:true});
  await assert.rejects(cleanup(),/full_workspace_cleanup_blocked/);
  f.finish(taskSessionId);
  await fs.writeFile(path.join(dir,"ignored.txt"),"valuable");
  await assert.rejects(cleanup(),/full_workspace_dirty_or_ignored/);
  assert.equal(await fs.readFile(path.join(dir,"ignored.txt"),"utf8"),"valuable");
  await fs.unlink(path.join(dir,"ignored.txt"));
  await fs.writeFile(path.join(dir,"tracked.txt"),"new");
  await assert.rejects(cleanup(),/full_workspace_dirty_or_ignored/);
  git(dir,"add","tracked.txt");git(dir,"commit","-m","new");
  await assert.rejects(cleanup(),/full_workspace_unmerged/);
  git(f.repo,"merge","--ff-only",r.binding.branch);
  assert.equal((await cleanup()).ok,true);
  await assert.rejects(fs.stat(dir),{code:"ENOENT"});
});
test("path escape and ambiguous pre-existing artifact fail without adoption",async t=>{
  const f=await fixture(t),s=f.service(),taskSessionId=f.make();
  await assert.rejects(s.ensure({principal,taskSessionId,attemptId:"outside",repoPath:f.root}),/path_not_allowed/);
  const workspaceId="ws-"+"f".repeat(32),plan=await f.manager.planOwned(f.repo,{workspaceId});
  await fs.mkdir(plan.rootRef,{recursive:true});
  await assert.rejects(f.manager.assertOwnedFresh({...plan,workspaceId,workspaceKind:"git",mode:"isolated"}),/full_workspace_already_exists/);
  assert.ok((await fs.stat(plan.rootRef)).isDirectory());
});

test("default Git binding reuses the exact existing worktree for multiple sessions",async t=>{
  const f=await fixture(t),s=f.service(),one=f.make(),two=f.make(),three=f.make();
  const shared=path.join(f.repo,".workspace","worktrees","shared-existing");
  await fs.mkdir(path.dirname(shared),{recursive:true});git(f.repo,"worktree","add","-b","shared-existing",shared);
  const before=git(f.repo,"worktree","list","--porcelain");
  const a=await s.ensure({principal,taskSessionId:one,attemptId:"one",kind:"git",repoPath:f.repo});
  const b=await s.ensure({principal,taskSessionId:two,attemptId:"two",kind:"git",repoPath:f.repo});
  const c=await s.ensure({principal,taskSessionId:three,attemptId:"three",kind:"git",repoPath:shared});
  assert.equal(a.binding.mode,"shared");assert.equal(b.binding.mode,"shared");
  assert.equal(a.binding.rootRef,b.binding.rootRef);
  assert.equal(c.binding.rootRef,await fs.realpath(shared));
  await assert.rejects(s.ensure({principal,taskSessionId:three,attemptId:"wrong",kind:"git",repoPath:f.repo}),/full_workspace_intent_mismatch/);
  const head=git(shared,"rev-parse","HEAD");
  await fs.writeFile(path.join(shared,"tracked.txt"),"new");
  git(shared,"add","tracked.txt");git(shared,"commit","-m","advance");
  await assert.rejects(s.ensure({principal,taskSessionId:three,attemptId:"stale",kind:"git",repoPath:shared,expectedHead:head}),/full_workspace_head_mismatch/);
  assert.equal((await s.resume({principal,taskSessionId:three,attemptId:"resume"})).binding.rootRef,c.binding.rootRef);
  assert.equal(git(f.repo,"worktree","list","--porcelain").replace(/HEAD [a-f0-9]+/g,"HEAD"),before.replace(/HEAD [a-f0-9]+/g,"HEAD"));
});
