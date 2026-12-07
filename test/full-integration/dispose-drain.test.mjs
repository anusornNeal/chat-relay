import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {setImmediate as nextTurn} from "node:timers/promises";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FileManager} from "../../agent/file-manager.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {startSupervisedFull} from "../../agent/full-runtime-supervisor.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const agentId="drain-fixture",principal={accountId:"owner",agentId};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true});
async function bounded(promise,ms=8000){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("fixture_deadline")),ms);})]);}
  finally{clearTimeout(timer);}
}
async function fixture(t,{supervised=false}={}){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"full-dispose-drain-"))),repo=path.join(root,"repo");
  const entered=deferred(),release=deferred(),recovering=deferred(),recovered=deferred();
  let runtime,edit,edits=0;
  t.after(async()=>{
    release.resolve();
    await edit?.catch(()=>{});
    await runtime?.dispose();
    await fs.rm(root,{recursive:true,force:true});
  });
  await fs.mkdir(repo);
  git(repo,"init","-b","main");git(repo,"config","user.email","test@example.test");git(repo,"config","user.name","Relay fixture");
  await fs.writeFile(path.join(repo,"original.txt"),"original\n");git(repo,"add",".");git(repo,"commit","-m","fixture");
  const scheduler=new CapabilityScheduler({full:true}),files=new FileManager(repo);
  const artifact={artifactId:"d".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.workspace.edit"]};
  const options={agentId,bootstrap:{headless:true,artifact,sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
    workspaceBroker:{git:new GitWorktreeManager([repo]),roots:()=>[repo],scheduler,terminalEnabled:false,
      files:{async editMany(...args){edits++;entered.resolve();await release.promise;return files.editMany(...args);}}},
    onState:state=>{if(state.state==="recovering")recovering.resolve(state);if(state.state==="available")recovered.resolve(state);}};
  runtime=await (supervised?startSupervisedFull(options):startRemoteFull(options));
  const request=(operation,input)=>createAuthorizedFullInvocation({operation,input},principal);
  const call=async(operation,input)=>{
    const response=await runtime.dispatch(request(operation,input));
    assert.equal(response.ok,true,JSON.stringify(response));return response.result;
  };
  const {session}=await call("full.session.ensure",{intent:"create",idempotencyKey:"drain-task"});
  const taskSessionId=session.taskSessionId;
  await call("full.workspace.ensure",{taskSessionId,kind:"git",mode:"main",repoPath:repo});
  return {runtime,scheduler,repo,release,recovering,recovered,request,taskSessionId,get edits(){return edits;},
    async beginEdit(){
      edit=runtime.dispatch(request("full.workspace.edit",{taskSessionId,operations:[{op:"create",relativePath:"created.txt",content:"created once\n"}]}));
      // Reject promptly if setup fails before the real file operation is reached.
      await bounded(Promise.race([entered.promise,edit.then(result=>{throw new Error("edit_gate_not_reached: "+JSON.stringify(result));})]));
      return {result:edit};
    }};
}

test("Full disposal drains an admitted Core FileManager edit before closing the host and releasing its guard",{timeout:25000},async t=>{
  const f=await fixture(t),{result:edit}=await f.beginEdit();
  assert.equal(f.runtime.pending,1);assert.equal(f.runtime.blocksLegacyEffects(),true);
  assert.equal(f.scheduler.snapshot().fullResources.active,1);
  let disposed=false;
  const disposal=f.runtime.dispose().then(result=>{disposed=true;return result;});
  const denied=await f.runtime.dispatch(f.request("full.session.list",{}));
  assert.equal(denied.ok,false);
  await nextTurn();
  assert.equal(disposed,false,"dispose must await the real Core operation");
  assert.equal(f.runtime.host.available,true,"the host stays open until the admitted operation settles");
  assert.equal(f.runtime.pending,1);assert.equal(f.runtime.blocksLegacyEffects(),true);
  assert.equal(f.scheduler.snapshot().fullResources.active,1);
  await assert.rejects(fs.readFile(path.join(f.repo,"created.txt")),{code:"ENOENT"});
  f.release.resolve();
  const response=await bounded(edit);
  assert.equal(response.ok,true);assert.equal(response.result.succeeded,1);
  const stopped=await bounded(disposal);
  assert.equal(stopped.confirmed,true);assert.equal(stopped.forced,undefined);
  assert.equal(await fs.readFile(path.join(f.repo,"created.txt"),"utf8"),"created once\n");
  assert.equal(f.edits,1);assert.equal(f.runtime.pending,0);assert.equal(f.runtime.blocksLegacyEffects(),false);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("Full-host crash retains the old Core edit and blocks replacement until actual I/O settles, without replay",{timeout:30000},async t=>{
  const f=await fixture(t,{supervised:true}),{result:edit}=await f.beginEdit();
  const oldEpoch=f.runtime.host.ownerEpoch,pid=f.runtime.host.processId;
  assert.ok(Number.isInteger(pid)&&pid>0);
  process.kill(pid);
  await bounded(f.recovering.promise);
  await nextTurn();
  assert.equal(f.runtime.available,false);assert.equal(f.runtime.blocksLegacyEffects(),true);
  assert.equal(f.runtime.host.ownerEpoch,oldEpoch);
  assert.ok(f.runtime.pending>=1);assert.equal(f.scheduler.snapshot().fullResources.active,1);
  assert.equal((await f.runtime.dispatch(f.request("full.session.list",{}))).ok,false);
  f.release.resolve();
  const response=await bounded(edit);
  assert.equal(response.ok,true);assert.equal(response.result.succeeded,1);
  await bounded(f.recovered.promise,12000);
  assert.notEqual(f.runtime.host.ownerEpoch,oldEpoch);
  assert.equal(f.runtime.available,true);assert.equal(f.runtime.blocksLegacyEffects(),false);
  assert.equal(f.runtime.status.effectsFenced,false);
  assert.equal(await fs.readFile(path.join(f.repo,"created.txt"),"utf8"),"created once\n");
  assert.equal(f.edits,1);assert.equal(f.scheduler.snapshot().fullResources.active,0);
});
