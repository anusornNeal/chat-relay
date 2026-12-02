import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {randomUUID,createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FileManager} from "../../agent/file-manager.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const agentId="batch-fixture",owner={accountId:"batch-owner",agentId},foreign={accountId:"foreign-owner",agentId};
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
const source="export function value0(){ return 1; }\n";
const consumer='import {value0} from "./source.ts";\nexport const value1 = value0();\n';
const queries=[{kind:"symbols",query:"value0"},{kind:"dependencies",files:["source.ts"],direction:"consumers"}];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function fixture(t,{batch=true,focus=batch,expand=focus}={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-batch-")),root=await fs.realpath(directory),repo=path.join(root,"repo"),outside=path.join(root,"outside");
  let runtime,allowed=[repo],admissions=0,inspections=0,revokeAtAdmission=false;
  t.after(async()=>{await runtime?.dispose();await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});});
  await fs.mkdir(repo);await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,"private.txt"),"outside private data");
  git(repo,"init","-b","main");git(repo,"config","user.email","test@example.test");git(repo,"config","user.name","Relay batch fixture");
  await fs.writeFile(path.join(repo,".gitignore"),".workspace/\n");
  await fs.writeFile(path.join(repo,"source.ts"),source);await fs.writeFile(path.join(repo,"consumer.ts"),consumer);
  git(repo,"add",".");git(repo,"commit","-m","fixture");
  const scheduler=new CapabilityScheduler({full:true}),manager=new GitWorktreeManager([repo]),files=new FileManager(repo);
  const runFull=scheduler.runFull.bind(scheduler),inspectShared=manager.inspectShared.bind(manager);
  scheduler.runFull=(action,work,options)=>{admissions++;return runFull(action,(...args)=>{if(revokeAtAdmission){allowed=[];revokeAtAdmission=false;}return work(...args);},options);};
  manager.inspectShared=async(...args)=>{inspections++;return inspectShared(...args);};
  const capabilities=["full.host","full.sessions","full.workspace.readonly","full.workspace.edit","full.intelligence",...(batch?["full.intelligence.batch"]:[]),...(focus?["full.intelligence.task-context","full.workspace.read-batch",...(expand?["full.intelligence.task-context.expand"]:[])]:[])];
  const artifact={artifactId:"c".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),capabilities};
  runtime=await startRemoteFull({agentId,bootstrap:{headless:true,artifact,sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
    workspaceBroker:{git:manager,roots:()=>allowed,scheduler,files,terminalEnabled:false}});
  const request=(operation,input,principal=owner)=>runtime.dispatch(createAuthorizedFullInvocation({operation,input},principal));
  const call=async(operation,input,principal=owner)=>{const result=await request(operation,input,principal);assert.equal(result.ok,true,JSON.stringify(result));return result.result;};
  const taskSessionId=(await call("full.session.ensure",{intent:"create",idempotencyKey:"fixture"})).session.taskSessionId;
  await call("full.workspace.ensure",{taskSessionId,kind:"git",mode:"main",repoPath:repo});
  return {root,repo,outside,runtime,scheduler,request,call,taskSessionId,get admissions(){return admissions;},get inspections(){return inspections;},revokeOnNextAdmission(){revokeAtAdmission=true;}};
}

test("batch refresh returns equivalent queries and fresh scoped files with one admission and one Git inspection",{timeout:30000},async t=>{
  const f=await fixture(t),taskSessionId=f.taskSessionId,before={admissions:f.admissions,inspections:f.inspections};
  assert.ok(f.runtime.capabilities.includes("full.intelligence.batch"));
  const batch=await f.call("full.intelligence.refresh",{taskSessionId,queries,readPaths:["source.ts","consumer.ts"]});
  assert.equal(batch.published,true);assert.equal(batch.batchComplete,true);
  assert.equal(f.admissions-before.admissions,1);assert.equal(f.inspections-before.inspections,1);
  assert.deepEqual(batch.queries.map(item=>[item.kind,item.ok]),[["symbols",true],["dependencies",true]]);
  for(let i=0;i<queries.length;i++){
    const {kind,...options}=queries[i];
    assert.deepEqual(batch.queries[i].result,await f.call("full.intelligence."+kind,{taskSessionId,...options}));
  }
  assert.ok(batch.queries[0].result.results.some(item=>item.name==="value0"));
  for(const [i,relativePath] of ["source.ts","consumer.ts"].entries()){
    const {ok,...read}=batch.reads[i];assert.equal(ok,true);
    assert.deepEqual(read,await f.call("full.workspace.read",{taskSessionId,relativePath}));
    assert.equal(read.fingerprint,"sha256:"+createHash("sha256").update(i===0?source:consumer).digest("hex"));
    assert.equal(read.provenance,"core-observed-file-read");
  }
  assert.equal(JSON.stringify(batch).includes(f.root),false,"public output must not expose the physical workspace root");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("batch read failures are explicit, bounded and do not discard successful current source or query results",{timeout:30000},async t=>{
  const f=await fixture(t),taskSessionId=f.taskSessionId;
  await fs.writeFile(path.join(f.repo,"too-large.txt"),"x".repeat(8193));
  await fs.writeFile(path.join(f.repo,"escaped.txt"),"\u0001".repeat(8000));
  const result=await f.call("full.intelligence.refresh",{taskSessionId,queries:[queries[0]],readPaths:["missing.txt","too-large.txt","escaped.txt","source.ts"]});
  assert.equal(result.published,true);assert.equal(result.batchComplete,false);assert.equal(result.truncated,true);
  assert.equal(result.queries[0].ok,true);
  assert.deepEqual(result.reads.slice(0,3).map(item=>item.error.code),["full_read_failed","full_read_too_large","full_response_too_large"]);
  assert.equal(result.reads[3].ok,true);assert.equal(result.reads[3].content,source);
  assert.ok(Buffer.byteLength(JSON.stringify(result),"utf8")<=40000);
  assert.equal(JSON.stringify(result).includes(f.root),false);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("batch source failures retain the shared lease until every started read settles",{timeout:30000},async t=>{
  const gate=deferred(),entered=deferred(),open=fs.open;
  let pending,settled=false;
  t.after(async()=>{gate.resolve();try{await pending;}finally{fs.open=open;}});
  const f=await fixture(t),taskSessionId=f.taskSessionId;
  fs.open=async function(target,...args){
    const handle=await open.call(this,target,...args);
    if(target===path.join(f.repo,"source.ts")){
      const read=handle.read.bind(handle);
      handle.read=async(...readArgs)=>{entered.resolve();await gate.promise;return read(...readArgs);};
    }
    return handle;
  };
  pending=f.call("full.intelligence.refresh",{taskSessionId,readPaths:["missing.txt","source.ts"]}).finally(()=>{settled=true;});
  await entered.promise;
  assert.equal(settled,false);assert.equal(f.scheduler.snapshot().fullResources.active,1);
  gate.resolve();const result=await pending;fs.open=open;
  assert.equal(result.batchComplete,false);assert.equal(result.reads[0].ok,false);assert.equal(result.reads[1].content,source);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("batch capability is optional and current authority still fences foreign accounts, aliases and revoked roots",{timeout:30000},async t=>{
  const old=await fixture(t,{batch:false}),oldId=old.taskSessionId;
  assert.equal(old.runtime.capabilities.includes("full.intelligence.batch"),false);
  const plain=await old.call("full.intelligence.refresh",{taskSessionId:oldId});
  assert.equal(Object.hasOwn(plain,"queries"),false);assert.equal(Object.hasOwn(plain,"reads"),false);assert.equal(Object.hasOwn(plain,"batchComplete"),false);
  const before=old.admissions;
  assert.equal((await old.request("full.intelligence.refresh",{taskSessionId:oldId,queries})).error,"full_capability_unavailable");
  assert.equal(old.admissions,before,"old artifacts reject batch before any admission or index refresh");
  const f=await fixture(t),taskSessionId=f.taskSessionId;
  assert.equal((await f.request("full.intelligence.refresh",{taskSessionId,queries,readPaths:["source.ts"]},foreign)).ok,false);
  const link=path.join(f.repo,"linked");await fs.symlink(f.outside,link,process.platform==="win32"?"junction":"dir");
  const alias=await f.call("full.intelligence.refresh",{taskSessionId,readPaths:["linked/private.txt","source.ts"]});
  assert.equal(alias.reads[0].ok,false);assert.equal(alias.reads[0].error.code,"full_unauthorized");assert.equal(alias.reads[1].ok,true);
  assert.equal(JSON.stringify(alias).includes("outside private data"),false);
  f.revokeOnNextAdmission();
  const revoked=await f.request("full.intelligence.refresh",{taskSessionId,readPaths:["source.ts"]});
  assert.equal(revoked.ok,false);assert.equal(revoked.error,"full_unauthorized");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
});

test("task-focused refresh delivers one-shot scoped code evidence and exact criteria in one admission", {timeout:30000}, async t=>{
 const f=await fixture(t),taskSessionId=f.taskSessionId;
 await fs.mkdir(path.join(f.repo,"legacy"));
 await fs.writeFile(path.join(f.repo,"legacy","source.ts"),source);
 assert.ok(f.runtime.capabilities.includes("full.intelligence.task-context"));
 const before={admissions:f.admissions,inspections:f.inspections};
 const taskContext={consumerId:"instant",query:"Reuse value0",phase:"implement",requirements:["Preserve value0 output","Preserve value0 output"],budgetBytes:8000};
 const result=await f.call("full.intelligence.refresh",{taskSessionId,taskContext});
 assert.equal(result.published,true);assert.equal(result.batchComplete,true);
 assert.equal(f.admissions-before.admissions,1);assert.equal(f.inspections-before.inspections,1);
 const pack=result.taskContext.pack;
 assert.equal(result.taskContext.ok,true);assert.equal(pack.requiredContextUnavailable,false);
 assert.equal(pack.deliveryId,null);assert.equal(pack.deliveryCursor,null);assert.equal(pack.taskFocus.acknowledgmentSupported,false);
 assert.equal(Object.hasOwn(result,"files"),false);assert.equal(Object.hasOwn(result,"graph"),false);
 assert.ok(pack.sourceRevisions.fileRevision);assert.equal(pack.sourceRevisions.graphRevisionMatchesFile,true);
 assert.ok(pack.items.every(r=>!Object.hasOwn(r,"itemId")&&!Object.hasOwn(r,"fingerprint")));
 assert.equal(pack.items.filter(x=>x.kind==="user-requirement").length,1);
 const candidate=pack.items.find(x=>x.kind==="code-candidate"&&x.content.path==="source.ts");
 assert.ok(candidate);assert.match(candidate.content.excerpt.preview,/function value0/);
 assert.equal(candidate.content.role,"imported-implementation-candidate");
 assert.equal(candidate.content.observedImporters,1);
 assert.ok(pack.taskFocus.deferredReferences.some(r=>r.path==="legacy/source.ts"&&r.role==="comparison-reference"));
 assert.ok(!pack.items.some(r=>r.kind==="code-candidate"&&r.content.path==="legacy/source.ts"));
 assert.match(pack.taskFocus.guidance,/preserve constraints/);
 assert.ok(candidate.content.related.some(x=>x.path==="consumer.ts"&&x.direction==="consumer"));
 assert.equal(candidate.source.fingerprint,"sha256:"+createHash("sha256").update(source).digest("hex"));
 assert.equal(candidate.source.revisionRef,"fileRevision");assert.equal(candidate.source.authority,false);
 assert.ok(Buffer.byteLength(JSON.stringify(pack))<=8000);
 assert.equal(pack.taskFocus.deliveredFiles,pack.items.filter(x=>x.kind==="code-candidate").length);
 assert.equal(JSON.stringify(result).includes(f.root),false);
 assert.deepEqual(pack.taskFocus.reviewCriteria.preserve,[1]);
 assert.equal(pack.taskFocus.reviewCriteria.count,1);
 assert.deepEqual(candidate.content.declaration.criteria,[1]);
 const expanded=await f.call("full.intelligence.refresh",{taskSessionId,taskContext:{...taskContext,detail:"expanded",budgetBytes:16000}});
 assert.equal(expanded.batchComplete,true);
 assert.equal(expanded.taskContext.pack.taskFocus.candidateLimit,12);
 assert.ok(expanded.taskContext.pack.items.some(r=>r.kind==="code-candidate"&&r.content.path==="legacy/source.ts"&&r.content.role==="comparison-reference"));
 assert.ok(Buffer.byteLength(JSON.stringify(expanded.taskContext.pack))<=16000);
 assert.equal((await f.request("full.intelligence.refresh",{taskSessionId,taskContext:{...taskContext,detail:"expanded"}},foreign)).ok,false);
 assert.equal((await f.request("full.intelligence.refresh",{taskSessionId,taskContext},foreign)).ok,false);
 const beforeRead={admissions:f.admissions,inspections:f.inspections};
 const reads=await f.call("full.workspace.read",{taskSessionId,relativePaths:["source.ts","consumer.ts","missing.ts"]});
 assert.equal(f.admissions-beforeRead.admissions,1);assert.equal(f.inspections-beforeRead.inspections,1);
 assert.equal(reads.batchComplete,false);assert.equal(reads.reads[0].content,source);assert.equal(reads.reads[1].content,consumer);assert.equal(reads.reads[2].ok,false);
 assert.equal((await f.request("full.workspace.read",{taskSessionId,relativePaths:["source.ts"]},foreign)).ok,false);
 const mixed=await f.call("full.intelligence.refresh",{taskSessionId,taskContext,queries,readPaths:["source.ts"]});
 assert.equal(mixed.batchComplete,true);assert.equal(mixed.taskContext.ok,true);assert.ok(mixed.queries.every(x=>x.ok));assert.equal(mixed.reads[0].content,source);
 const tight=await f.call("full.intelligence.refresh",{taskSessionId,taskContext:{...taskContext,budgetBytes:4096,requirements:Array.from({length:32},(_,i)=>"Requirement "+i+" "+ "x".repeat(450))}});
 assert.equal(tight.batchComplete,false);assert.equal(tight.taskContext.ok,true);assert.equal(tight.taskContext.pack.requiredContextUnavailable,true);
 assert.ok(tight.taskContext.pack.omissions.essential>0);
 assert.ok(Buffer.byteLength(JSON.stringify(tight.taskContext.pack))<=4096);
 assert.equal(f.scheduler.snapshot().fullResources.active,0);
});
test("one-shot coding preparation reuses automatic session and shared checkout; partial failures are explicit",{timeout:30000},async t=>{
 const f=await fixture(t);
 const context={consumerId:"coding",query:"Reuse value0",phase:"implement",requirements:["Preserve output"]};
 assert.ok(f.runtime.capabilities.includes("full.coding.prepare"));
 const key="auto-chat-act_"+"a".repeat(20),title="Chat aaaaaaaa";
 const existing=(await f.call("full.session.ensure",{intent:"create",idempotencyKey:key,title})).session.taskSessionId;
 const input={idempotencyKey:key,title,repoPath:f.repo,taskContext:context};
 const beforeWorktrees=git(f.repo,"worktree","list","--porcelain");
 const prepared=await f.call("full.coding.prepare",input);
 assert.equal(prepared.state,"prepared");
 assert.equal(prepared.taskSessionId,existing);
 assert.deepEqual(prepared.completed,["session","workspace","intelligence"]);
 assert.equal(prepared.workspace.mode,"shared");
 assert.equal(prepared.intelligence.taskContext.ok,true);
 assert.equal(prepared.intelligence.taskContext.pack.requiredContextUnavailable,false);
 assert.ok(prepared.intelligence.taskContext.pack.items.some(i=>i.kind==="code-candidate"&&i.content.path==="source.ts"));
 assert.equal(JSON.stringify(prepared).includes(f.root),false);
 assert.equal((await f.call("full.coding.prepare",input)).taskSessionId,existing);
 assert.equal((await f.call("full.coding.prepare",{taskSessionId:existing,taskContext:context})).state,"prepared");
 // Existing main or isolated workspace can be explicitly reused without rebinding.
 assert.equal((await f.call("full.coding.prepare",{taskSessionId:f.taskSessionId,taskContext:context})).state,"prepared");
 const denied=await f.request("full.coding.prepare",{taskSessionId:existing,taskContext:context},foreign);
 assert.equal(denied.ok,false);
 assert.equal(denied.result.stage,"intelligence");
 assert.ok(!denied.result.intelligence);
 const mismatch=await f.request("full.coding.prepare",{taskSessionId:existing,repoPath:f.outside,taskContext:context});
 assert.equal(mismatch.ok,false);
 assert.equal(mismatch.result.stage,"workspace");
 assert.equal(mismatch.result.taskSessionId,existing);
 assert.ok(!mismatch.result.intelligence);
 const constrained=await f.request("full.coding.prepare",{taskSessionId:existing,taskContext:{...context,budgetBytes:4096,requirements:Array.from({length:32},(_,i)=>"Criterion "+i+" "+"x".repeat(450))}});
 assert.equal(constrained.ok,false);
 assert.equal(constrained.error,"full_coding_context_incomplete");
 assert.equal(constrained.result.intelligence.taskContext.pack.requiredContextUnavailable,true);
 assert.equal((await f.call("full.session.list",{})).items.length,2);
 assert.equal(git(f.repo,"worktree","list","--porcelain"),beforeWorktrees);
 assert.equal(f.scheduler.snapshot().fullResources.active,0);
});
test("Full binds and edits the exact registered user worktree, never main or a reserved checkout",{timeout:30000},async t=>{
 const f=await fixture(t),shared=path.join(f.repo,".workspace","worktrees","benchmark");
 await fs.mkdir(path.dirname(shared),{recursive:true});
 git(f.repo,"worktree","add","-b","benchmark",shared);
 const head=git(shared,"rev-parse","HEAD");
 await fs.writeFile(path.join(shared,"source.ts"),"export function value0(){ return 42; }\n");
 const context={consumerId:"benchmark",query:"value0",phase:"implement",requirements:["Use the benchmark checkout"]};
 const newSession=async key=>(await f.call("full.session.ensure",{intent:"create",idempotencyKey:key})).session.taskSessionId;
 const id=await newSession("benchmark"),bind={taskSessionId:id,kind:"git",repoPath:shared};
 const before=git(f.repo,"worktree","list","--porcelain");
 assert.equal((await f.request("full.workspace.ensure",{...bind,mode:"main"})).error,"full_workspace_main_path_mismatch");
 assert.equal((await f.request("full.workspace.ensure",{...bind,expectedBranch:"wrong"})).error,"full_workspace_branch_mismatch");
 assert.equal((await f.request("full.workspace.ensure",{...bind,expectedHead:"0".repeat(40)})).error,"full_workspace_head_mismatch");
 assert.equal((await f.call("full.session.snapshot",{taskSessionId:id})).workspace,null);
 const prepared=await f.call("full.coding.prepare",{taskSessionId:id,repoPath:shared,expectedBranch:"benchmark",expectedHead:head,taskContext:context});
 assert.equal(prepared.state,"prepared");assert.equal(prepared.workspace.mode,"shared");
 assert.equal(prepared.workspace.branch,"benchmark");assert.equal(prepared.workspace.baseCommit,head);
 const read=await f.call("full.workspace.read",{taskSessionId:id,relativePath:"source.ts"});
 assert.match(read.content,/return 42/);
 const write=await f.call("full.workspace.edit",{taskSessionId:id,operations:[{op:"edit",relativePath:"source.ts",edits:[{oldText:"return 42",newText:"return 43"}]}]});
 assert.equal(write.succeeded,1);
 assert.match(await fs.readFile(path.join(shared,"source.ts"),"utf8"),/return 43/);
 assert.equal(await fs.readFile(path.join(f.repo,"source.ts"),"utf8"),source);
 assert.equal(git(f.repo,"worktree","list","--porcelain"),before);
 assert.equal((await f.request("full.workspace.ensure",{...bind,repoPath:f.repo})).ok,false);
 const reserved=path.join(path.dirname(shared),"full-ws-"+"a".repeat(32));
 git(f.repo,"worktree","add","-b","renamed-owner",reserved);
 const reservedId=await newSession("reserved");
 assert.equal((await f.request("full.workspace.ensure",{taskSessionId:reservedId,kind:"git",repoPath:reserved})).error,"full_workspace_requires_owner");
 const ownedBranch=path.join(path.dirname(shared),"moved-owner");
 git(f.repo,"worktree","add","-b","relay-full/ws-"+"b".repeat(32),ownedBranch);
 assert.equal((await f.request("full.workspace.ensure",{taskSessionId:reservedId,kind:"git",repoPath:ownedBranch})).error,"full_workspace_requires_owner");
 assert.equal((await f.call("full.session.snapshot",{taskSessionId:reservedId})).workspace,null);
});

test("older providers reject focused retrieval before workspace admission", {timeout:30000}, async t=>{
 const old=await fixture(t,{batch:true,focus:false}),before=old.admissions;
 assert.equal(old.runtime.capabilities.includes("full.intelligence.task-context"),false);
 assert.equal(old.runtime.capabilities.includes("full.coding.prepare"),false);
 const unstarted=await old.request("full.coding.prepare",{idempotencyKey:"must-not-create",repoPath:old.repo,taskContext:{consumerId:"instant",query:"value0"}});
 assert.equal(unstarted.error,"full_capability_unavailable");
 assert.equal((await old.call("full.session.list",{})).items.length,1);
 const result=await old.request("full.intelligence.refresh",{taskSessionId:old.taskSessionId,taskContext:{consumerId:"instant",query:"value0"}});
 assert.equal(result.error,"full_capability_unavailable");assert.equal(old.admissions,before);
 assert.equal((await old.request("full.workspace.read",{taskSessionId:old.taskSessionId,relativePaths:["source.ts"]})).error,"full_capability_unavailable");
 assert.equal(old.admissions,before);
});

test("older task-context provider keeps compact retrieval but rejects expansion before admission",{timeout:30000},async t=>{
 const f=await fixture(t,{focus:true,expand:false}),before=f.admissions;
 const taskContext={consumerId:"older",query:"value0"};
 assert.ok(f.runtime.capabilities.includes("full.intelligence.task-context"));
 assert.ok(!f.runtime.capabilities.includes("full.intelligence.task-context.expand"));
 const rejected=await f.request("full.intelligence.refresh",{taskSessionId:f.taskSessionId,taskContext:{...taskContext,detail:"expanded"}});
 assert.equal(rejected.error,"full_capability_unavailable");
 assert.equal(f.admissions,before);
 const compact=await f.call("full.intelligence.refresh",{taskSessionId:f.taskSessionId,taskContext});
 assert.equal(compact.taskContext.ok,true);
 assert.equal(compact.taskContext.pack.taskFocus.candidateLimit,6);
});
