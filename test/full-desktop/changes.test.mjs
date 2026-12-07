import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {canonicalFileResource} from "../../agent/full-resources.mjs";
import {createRemoteWorkspaceBroker} from "../../agent/full-workspace-broker.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {AGENT_EFFECT_KEY} from "../../agent/full-job-broker.mjs";
import {readPresentationChanges,presentationChangePath} from "../../agent/full-presentation-changes.mjs";
import {createDesktopService,redactPresentationText} from "../../agent/full-desktop-broker.mjs";
import {createSessionProvider} from "../../packages/full-runtime/src/host/session-provider.mjs";
import {createAuthorizedFullInvocation,parseAuthorizedFullInvocation,parseRemoteFullRequest,PRESENTATION_WORKSPACE_OPERATION} from "../../packages/full-contracts/remote-session.mjs";

const git=(root,...args)=>execFileSync("git",["-C",root,...args],{encoding:"utf8",windowsHide:true,stdio:["ignore","pipe","pipe"],
  env:{...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),GIT_CONFIG_NOSYSTEM:"1"}});
async function fixture(t,{commit=true}={}){
  const directory=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-changes-")));
  const root=path.join(directory,"repo"),home=path.join(directory,"home");
  await fs.mkdir(root);await fs.mkdir(home);
  // Hosted runners can have global LFS filters. Positive fixtures should use
  // a clean Git home; explicit filter rejection remains tested below.
  const previousHome=process.env.HOME,previousXdg=process.env.XDG_CONFIG_HOME;
  process.env.HOME=home;process.env.XDG_CONFIG_HOME=path.join(home,".config");
  t.after(async()=>{
    if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome;
    if(previousXdg===undefined)delete process.env.XDG_CONFIG_HOME;else process.env.XDG_CONFIG_HOME=previousXdg;
    await fs.rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  });
  git(root,"init","-b","main");git(root,"config","user.name","Relay fixture");git(root,"config","user.email","relay@example.test");git(root,"config","core.autocrlf","false");
  await fs.writeFile(path.join(root,"tracked.txt"),"one\ntwo\n");
  await fs.writeFile(path.join(root,"old.txt"),"rename me\n");
  await fs.writeFile(path.join(root,"delete.txt"),"remove\n");
  await fs.writeFile(path.join(root,".gitignore"),".workspace/\nignored.txt\n");
  if(commit){git(root,"add",".");git(root,"commit","-m","initial");}
  const checkTarget=async target=>{const relative=path.relative(root,target);return !path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep);};
  const read=overrides=>readPresentationChanges({root,taskSessionId:"task-a",workspaceId:"workspace-a",checkTarget,redact:redactPresentationText,...overrides});
  return {directory,root,home,read,checkTarget};
}
test("real Git changes show net counts, renames, deletions and lazy literal-path diffs",async t=>{
  const f=await fixture(t);
  await fs.writeFile(path.join(f.root,"tracked.txt"),"one\nthree\n");
  await fs.unlink(path.join(f.root,"delete.txt"));
  git(f.root,"mv","old.txt","renamed.txt");
  await fs.writeFile(path.join(f.root,"--option[1].txt"),"literal file\n");
  await fs.writeFile(path.join(f.root,"--option1.txt"),"other file\n");
  const view=await f.read();
  assert.equal(view.state,"ready");assert.equal(view.source,"git-working-tree");
  const changed=view.files.find(file=>file.path==="tracked.txt");
  assert.equal(changed.status,"modified");assert.equal(changed.additions,1);assert.equal(changed.deletions,1);
  const renamed=view.files.find(file=>file.path==="renamed.txt");
  assert.equal(renamed.status,"renamed");assert.equal(renamed.previousPath,"old.txt");
  assert.equal(view.files.find(file=>file.path==="delete.txt").deletions,1);
  assert.equal(view.files.find(file=>file.path==="--option[1].txt").additions,null);
  const diff=await f.read({relativePath:"tracked.txt"});
  assert.equal(diff.state,"ready");assert.match(diff.text,/-two\n\+three/);assert.equal(diff.additions,1);
  const literal=await f.read({relativePath:"--option[1].txt"});
  assert.equal(literal.state,"ready");assert.match(literal.text,/\+literal file/);assert.doesNotMatch(literal.text,/other file/);
  assert.equal(literal.additions,1);assert.equal(literal.deletions,0);
  assert.equal(git(f.root,"rev-parse","HEAD").trim().length,40);
});
test("sensitive files, ignored content and traversal are never exposed as diff paths",async t=>{
  const f=await fixture(t);
  for(const name of [".env",".env.local",".npmrc",".relay-workspace-owner.json","credentials.json","private.pem","ignored.txt"])await fs.writeFile(path.join(f.root,name),"private-value");
  await fs.mkdir(path.join(f.root,".workspace"));await fs.writeFile(path.join(f.root,".workspace","private.txt"),"private-value");
  const view=await f.read();assert.equal(view.state,"ready");assert.deepEqual(view.files,[]);assert.equal(view.truncated,true);
  for(const relativePath of ["../outside.txt","/etc/passwd","C:/private.txt",".git/config",".relay-workspace-owner.json",".env","a/../b","a\\b","a\nname"]){
    assert.equal(presentationChangePath(relativePath),false);
    await assert.rejects(f.read({relativePath}),{code:"full_invalid_presentation_input"});
  }
  await assert.rejects(f.read({checkTarget:async()=>false}),{code:"full_unauthorized"});
});
test("binary and oversized files are explicit, source text is bounded and redacted",async t=>{
  const f=await fixture(t);
  await fs.writeFile(path.join(f.root,"binary.dat"),Buffer.from([1,0,255]));
  await fs.writeFile(path.join(f.root,"large.txt"),"x".repeat(256*1024+1));
  await fs.writeFile(path.join(f.root,"log.txt"),"access_token=fixture-private-token\n"+"ก".repeat(18000));
  const binary=await f.read({relativePath:"binary.dat"});
  assert.equal(binary.state,"unavailable");assert.equal(binary.binary,true);assert.equal(binary.text,"");
  const large=await f.read({relativePath:"large.txt"});
  assert.equal(large.state,"unavailable");assert.equal(large.truncated,true);
  const text=await f.read({relativePath:"log.txt"});
  assert.equal(text.state,"ready");assert.equal(text.truncated,true);assert.ok(text.text.length<=12000);
  assert.doesNotMatch(text.text,/fixture-private-token/);assert.match(text.text,/\[redacted\]/);
  assert.ok(Buffer.byteLength(JSON.stringify(text))<=48000);
  assert.equal((await f.read({relativePath:"tracked.txt"})).state,"unavailable","clean file must not fabricate a patch");
});
test("unborn repositories get real added-file content without inventing a HEAD",async t=>{
  const f=await fixture(t,{commit:false});
  git(f.root,"add","tracked.txt");
  const diff=await f.read({relativePath:"tracked.txt"});
  assert.equal(diff.state,"ready");assert.equal(diff.additions,2);assert.match(diff.text,/--- \/dev\/null/);
  assert.equal((await f.read()).files.find(file=>file.path==="tracked.txt").status,"added");
});
test("changed-file list stays bounded and does not retain file content",async t=>{
  const f=await fixture(t);
  await Promise.all(Array.from({length:108},(_,index)=>fs.writeFile(path.join(f.root,"new-"+index+".txt"),"value")));
  const view=await f.read();assert.equal(view.state,"ready");assert.equal(view.files.length,100);assert.equal(view.truncated,true);
  assert.ok(view.files.every(file=>!Object.hasOwn(file,"text")));assert.ok(Buffer.byteLength(JSON.stringify(view))<=48000);
});
test("junction/symlink aliases cannot disclose an outside file",async t=>{
  const f=await fixture(t),outside=path.join(f.directory,"outside");await fs.mkdir(outside);await fs.writeFile(path.join(outside,"private.txt"),"outside-private-value");
  try{await fs.symlink(outside,path.join(f.root,"alias"),process.platform==="win32"?"junction":"dir");}
  catch(error){if(["EPERM","EACCES"].includes(error.code)){t.skip("symlink privilege unavailable");return;}throw error;}
  const view=await f.read();assert.equal(view.files.some(file=>file.path.startsWith("alias/")),false);
  try{const diff=await f.read({relativePath:"alias/private.txt"});assert.equal(diff.state,"unavailable");assert.doesNotMatch(diff.text,/outside-private-value/);}
  catch(error){assert.equal(error.code,"full_unauthorized");}
});
test("monitor refuses configured clean/process filters without executing them",async t=>{
  const f=await fixture(t),marker=path.join(f.directory,"filter-ran");
  const script=path.join(f.directory,"filter.cjs");
  await fs.writeFile(script,"require('node:fs').writeFileSync("+JSON.stringify(marker)+",'ran')");
  git(f.root,"config","filter.fixture.clean",'"'+process.execPath+'" "'+script+'"');
  await fs.writeFile(path.join(f.root,".gitattributes"),"*.txt filter=fixture\n");
  await fs.writeFile(path.join(f.root,"tracked.txt"),"changed\n");
  const view=await f.read();assert.equal(view.state,"unavailable");assert.match(view.reason,/custom Git filters/);
  await assert.rejects(fs.stat(marker),{code:"ENOENT"});
});
test("monitor also refuses inherited global clean filters without executing them",async t=>{
  const f=await fixture(t),marker=path.join(f.directory,"global-filter-ran"),script=path.join(f.directory,"global-filter.cjs");
  await fs.writeFile(script,"require('node:fs').writeFileSync("+JSON.stringify(marker)+",'ran')");
  git(f.root,"config","--global","filter.fixture.clean",'"'+process.execPath+'" "'+script+'"');
  await fs.writeFile(path.join(f.root,".gitattributes"),"*.txt filter=fixture\n");
  await fs.writeFile(path.join(f.root,"tracked.txt"),"changed\n");
  const view=await f.read();assert.equal(view.state,"unavailable");assert.match(view.reason,/custom Git filters/);
  await assert.rejects(fs.stat(marker),{code:"ENOENT"});
});
test("pre-aborted reads perform no Git work",async t=>{
  const f=await fixture(t),controller=new AbortController();controller.abort();
  await assert.rejects(f.read({signal:controller.signal}),{code:"full_cancelled_before_start"});
});
const principal={accountId:"owner",agentId:"agent",scopes:["read"]};
async function admittedFixture(t){
  const f=await fixture(t),manager=new GitWorktreeManager([f.root]);
  const binding={workspaceId:"workspace-a",taskSessionId:"task-a",workspaceKind:"git",mode:"main",state:"ready",...await manager.planShared(f.root,{mode:"main"})};
  const scheduler=new CapabilityScheduler({full:true,fullResourceOptions:{samplePressure:()=>({memoryPressure:false})}});
  let bindingReads=0,lastSignal;
  const host={ownerEpoch:"admission-epoch",operations:[PRESENTATION_WORKSPACE_OPERATION],request:async(operation,_payload,options)=>{
    assert.equal(operation,PRESENTATION_WORKSPACE_OPERATION);bindingReads++;lastSignal=options.signal;return {workspace:binding};
  }};
  const artifact={capabilities:["full.workspace.readonly"],executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url))};
  const broker=await createRemoteWorkspaceBroker({host,artifact,git:manager,roots:()=>[f.root],scheduler});
  const invocation=createAuthorizedFullInvocation({operation:"full.session.snapshot",input:{taskSessionId:"task-a",consumerId:"presentation-changes"}},principal);
  const parsed=parseAuthorizedFullInvocation(invocation,"agent");
  const fileKey=await canonicalFileResource(binding.rootRef,{checkTarget:f.checkTarget});
  const owner={accountId:principal.accountId,agentId:principal.agentId,taskSessionId:"task-a"};
  function holdWriter(){
    const ticket=scheduler.fullAdmission.register({owner,ownerEpoch:host.ownerEpoch,attemptId:"writer",priority:"task",ready:()=>true,
      claims:[{key:AGENT_EFFECT_KEY,mode:"exclusive"},{key:"workspace:"+binding.workspaceId,mode:"write"},{key:"git:"+fileKey,mode:"exclusive"},{key:fileKey,mode:"write"}]});
    const lease=scheduler.fullAdmission.tryGrant(ticket);assert.ok(lease);t.after(()=>lease.finishRequest(false));return lease;
  }
  return {...f,scheduler,holdWriter,get bindingReads(){return bindingReads;},get lastSignal(){return lastSignal;},
    admitted:(input={},signal)=>broker.presentationChanges(invocation,parsed,{taskSessionId:"task-a",...input},signal,redactPresentationText)};
}
test("Changes returns bounded busy while a real exclusive admission is held, then recovers real Git reads",{timeout:15000},async t=>{
  const f=await admittedFixture(t);await fs.writeFile(path.join(f.root,"tracked.txt"),"one\nthree\n");
  const lease=f.holdWriter();
  const list=await f.admitted();
  assert.equal(list.state,"unavailable");assert.deepEqual(list.files,[]);
  assert.equal(list.reason,"Workspace is busy. Refresh Changes after the running operation finishes.");
  const diff=await f.admitted({relativePath:"tracked.txt"});
  assert.equal(diff.state,"unavailable");assert.equal(diff.text,"");assert.equal(diff.reason,list.reason);
  assert.equal(f.bindingReads,2,"queued requests never enter workspace verification or Git reading");
  assert.equal(f.scheduler.fullAdmission.snapshot().pending,0);
  assert.equal(f.scheduler.fullAdmission.snapshot().active,1,"busy display must not release or weaken the writer claim");
  lease.finishRequest(false);
  const ready=await f.admitted();assert.equal(ready.state,"ready");assert.equal(ready.files.find(file=>file.path==="tracked.txt").additions,1);
  const recovered=await f.admitted({relativePath:"tracked.txt"});assert.equal(recovered.state,"ready");assert.match(recovered.text,/-two\n\+three/);
  assert.equal(f.scheduler.fullAdmission.snapshot().pending,0);assert.equal(f.scheduler.fullAdmission.snapshot().active,0);
});
test("closing a view withdraws its queued Changes admission before the writer releases",{timeout:15000},async t=>{
  const f=await admittedFixture(t),lease=f.holdWriter(),controller=new AbortController();
  // Admission subscriptions announce capacity/pressure changes, not enqueue.
  // Observe real registration without changing its behavior, then cross the
  // synchronous lane enqueue boundary before cancelling the actual ticket.
  const register=f.scheduler.fullAdmission.register.bind(f.scheduler.fullAdmission);
  const queued=new Promise(resolve=>{
    t.mock.method(f.scheduler.fullAdmission,"register",options=>{
      const ticket=register(options);queueMicrotask(resolve);return ticket;
    });
  });
  const outcome=f.admitted({relativePath:"tracked.txt"},controller.signal).then(value=>({value}),error=>({error}));
  await queued;
  assert.equal(f.scheduler.fullAdmission.snapshot().pending,1);
  assert.equal(f.scheduler.snapshot().filesystem.queued,1);
  controller.abort();
  const result=await outcome;assert.equal(result.error?.code,"full_cancelled_before_start");assert.equal(result.value,undefined);
  assert.equal(f.lastSignal,controller.signal,"private binding requests share the view cancellation signal");
  assert.equal(f.bindingReads,1);assert.equal(f.scheduler.fullAdmission.snapshot().pending,0);
  assert.equal(f.scheduler.fullAdmission.snapshot().active,1,"closing the view cannot cancel the active writer");
  lease.finishRequest(false);assert.equal(f.scheduler.fullAdmission.snapshot().active,0);
});
test("Changes commands keep current read-only authority and fence revoked or late results",async()=>{
  let observed,effects=0;
  const response={taskSessionId:"task-a",workspaceId:"workspace-a",state:"ready",source:"git-working-tree",observedAt:new Date().toISOString(),files:[],truncated:false};
  const service=createDesktopService({principal,dispatch:async()=>{throw Error("unused");},authorizePrincipal:async()=>principal,readChanges:async(invocation,input)=>{
    observed={invocation,input};effects++;return response;
  }});
  assert.equal(service.commands["changes.list"].available,true);assert.equal(service.commands["job.output"].available,false);
  assert.equal(await service.command({action:"changes.list",input:{taskSessionId:"task-a"}}),response);
  assert.equal(observed.invocation.operation,"full.session.snapshot");assert.deepEqual(observed.invocation.principal.scopes,["read"]);
  for(const input of [{taskSessionId:"task-a",root:"/elsewhere"},{taskSessionId:"task-a",relativePath:"tracked.txt"},{}])await assert.rejects(service.command({action:"changes.list",input}),/full_invalid_presentation_input/);
  assert.equal(effects,1);
  let finish;
  const controller=new AbortController(),pending=createDesktopService({principal,dispatch:async()=>{},readChanges:()=>new Promise(resolve=>{finish=resolve;})});
  const result=pending.command({action:"changes.list",input:{taskSessionId:"task-a"},signal:controller.signal});
  await Promise.resolve();controller.abort();finish(response);await assert.rejects(result,{code:"full_cancelled_before_start"});
  const denied=createDesktopService({principal,dispatch:async()=>{},authorizePrincipal:async()=>({...principal,scopes:[]}),readChanges:async()=>{throw Error("must not run");}});
  await assert.rejects(denied.command({action:"changes.list",input:{taskSessionId:"task-a"}}),{code:"full_presentation_permission_denied"});
  const absent=createDesktopService({principal,dispatch:async()=>{}});assert.equal(absent.commands["changes.list"].available,false);
});
test("private presentation workspace lookup is not a public operation and isolates accounts",async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-private-changes-")),provider=createSessionProvider();
  t.after(async()=>{await provider.close();await fs.rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});});
  await provider.initialize({ownerEpoch:"owner-epoch",configuration:{agentId:"agent",sessionDirectory:directory},allowedCapabilities:["full.sessions","full.workspace.readonly"]});
  const invocation=createAuthorizedFullInvocation({operation:"full.session.ensure",input:{intent:"create",idempotencyKey:"new"}},principal);
  const created=await provider.operations["full.session.ensure"].handler(invocation,{signal:new AbortController().signal});
  const taskSessionId=created.session.taskSessionId;
  const request=owner=>({invocation:createAuthorizedFullInvocation({operation:"full.session.snapshot",input:{taskSessionId}},owner)});
  const context={taskSessionId,signal:new AbortController().signal};
  const result=await provider.operations[PRESENTATION_WORKSPACE_OPERATION].handler(request(principal),context);
  assert.equal(result.workspace,null);
  await assert.rejects(provider.operations[PRESENTATION_WORKSPACE_OPERATION].handler(request({...principal,accountId:"foreign"}),context),{code:"full_unauthorized"});
  await assert.rejects(provider.operations[PRESENTATION_WORKSPACE_OPERATION].handler({invocation},context),{code:"full_unauthorized"});
  assert.throws(()=>parseRemoteFullRequest({operation:PRESENTATION_WORKSPACE_OPERATION,input:{taskSessionId}}));
});
