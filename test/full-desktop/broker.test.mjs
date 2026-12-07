import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {syncBuiltinESMExports} from "node:module";
import {setImmediate as nextTurn} from "node:timers/promises";
import childProcess from "node:child_process";
import {createDesktopService,createFullDesktopBroker,redactPresentationText} from "../../agent/full-desktop-broker.mjs";

const principal={accountId:"owner-a",agentId:"agent-a",scopes:["read","write","terminal"]};
const cursor={consumerId:"gui-a",producerEpoch:"host-a",sequence:1};

test("GUI exposes owned display reads and confirmed local Quit, never task mutations",async()=>{
  const calls=[];let quits=0;
  const service=createDesktopService({principal,allowTerminal:true,requestQuit:()=>quits++,dispatch:async p=>{calls.push(p);return {ok:true,result:{chunks:[],outputAvailable:true}};}});
  for(const action of ["terminal.exec","session.create","session.resume","session.new-attempt","workspace.ensure","job.cancel","session.delete"])await assert.rejects(service.command({action,input:{}}),/full_invalid_presentation_input/);
  assert.deepEqual(Object.keys(service.commands),["job.output","changes.list","changes.diff","agent.quit"]);
  assert.equal(service.commands["changes.list"].available,false);assert.equal(service.commands["changes.diff"].available,false);
  for(const input of [{},{confirmed:false},{confirmed:true,taskSessionId:"s-a"}])await assert.rejects(service.command({action:"agent.quit",input}),/full_/);
  assert.equal(quits,0);assert.equal(calls.length,0);
  assert.deepEqual(await service.command({action:"agent.quit",input:{confirmed:true}}),{acknowledged:true});
  assert.equal(quits,1);assert.equal(calls.length,0);
  await service.command({action:"job.output",input:{taskSessionId:"s-a",jobId:"job-a"}});
  assert.equal(calls[0].operation,"full.job.read");
  assert.equal(calls[0].principal.accountId,principal.accountId);
});
test("out-of-order output authorization cannot resurrect revoked grants",async()=>{
  const pending=[];let effects=0;
  const service=createDesktopService({principal,allowTerminal:true,authorizePrincipal:()=>new Promise(resolve=>pending.push(resolve)),dispatch:async()=>{effects++;return {ok:true,result:{}};}});
  const input={taskSessionId:"s-a",jobId:"job-a"};
  const first=assert.rejects(service.command({action:"job.output",input}),/full_presentation_permission_denied/);
  const second=assert.rejects(service.command({action:"job.output",input}),/full_presentation_permission_denied/);
  assert.equal(pending.length,2);
  pending[1]({...principal,scopes:["read"]});await second;
  pending[0](principal);await first;assert.equal(effects,0);
});
test("cancelled authorization never dispatches a late output read",async()=>{
  let finish,effects=0;const controller=new AbortController();
  const service=createDesktopService({principal,allowTerminal:true,authorizePrincipal:()=>new Promise(resolve=>{finish=resolve;}),dispatch:async()=>{effects++;return {ok:true,result:{}};}});
  const done=assert.rejects(service.command({action:"job.output",input:{taskSessionId:"s-a",jobId:"job-a"},signal:controller.signal}),/full_cancelled_before_start/);
  controller.abort();finish(principal);await done;assert.equal(effects,0);
});
test("offline monitor stays available without exposing account task data",async()=>{
  let quits=0,effects=0;const monitor={connection:"reconnecting"};
  const service=createDesktopService({principal,allowTerminal:true,monitorSnapshot:()=>monitor,requestQuit:()=>quits++,authorizePrincipal:async()=>{throw Object.assign(Error("offline"),{code:"full_desktop_authorization_unavailable"});},dispatch:async()=>{effects++;return {ok:true,result:{}};}});
  const view=await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:"s-a"}});
  assert.deepEqual(view.sessions,[]);assert.equal(view.detail,null);assert.equal(view.sessionAccess,"unavailable");
  assert.deepEqual(view.monitor,{...monitor,activity:[]});assert.equal(view.commands["job.output"].available,false);
  assert.equal(view.commands["agent.quit"].available,true);assert.equal(effects,0);
  await service.command({action:"agent.quit",input:{confirmed:true}});assert.equal(quits,1);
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


test("stopped-unknown proof affects active-job selection without exposing job cancellation",async()=>{
  let stopped=false,effects=0;
  const unknown=()=>({jobId:"unknown-job",state:"outcome-unknown",...(stopped?{stopConfirmed:true}:{})});
  const service=createDesktopService({principal,allowTerminal:true,dispatch:async invocation=>{
    effects++;
    if(invocation.operation==="full.session.list")return {ok:true,result:{items:[{taskSessionId:"s-a",title:"Task",status:"active"}],next:null}};
    assert.equal(invocation.operation,"full.session.snapshot");
    return {ok:true,result:{session:{taskSessionId:"s-a",title:"Task",status:"active",facts:{}},jobs:[unknown(),{jobId:"live-job",state:"running"}]}};
  }});
  let view=await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:"s-a"}});
  assert.equal(view.detail.job.jobId,"unknown-job");
  stopped=true;view=await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:"s-a"}});
  assert.equal(view.detail.job.jobId,"live-job");assert.equal(view.detail.jobs[0].state,"outcome-unknown");
  assert.equal(Object.hasOwn(view.detail.jobs[0],"stopConfirmed"),false);
  const before=effects;
  await assert.rejects(service.command({action:"job.cancel",input:{taskSessionId:"s-a",jobId:"unknown-job"}}),/full_invalid_presentation_input/);
  assert.equal(effects,before);
});

test("snapshot and output reads cannot create an invalidation feedback loop",()=>{
  const service=createDesktopService({principal,dispatch:async()=>({ok:true,result:{}})});
  for(const operation of ["full.session.list","full.session.snapshot","full.session.export","full.session.delete","full.job.read"])assert.equal(service.completed({principal,operation,input:{taskSessionId:"s-a"}},{ok:true}),false);
  assert.equal(service.completed({principal:{...principal,accountId:"other"},operation:"full.task.status",input:{taskSessionId:"s-a"}},{ok:true}),false);
  assert.equal(service.completed({principal,operation:"full.task.status",input:{taskSessionId:"s-a"}},{ok:true}),true);
});


test("logical deletion forgets only scoped GUI activity and clears an unavailable saved selection",async()=>{
  const rows=new Map(["s-a","s-b"].map(taskSessionId=>[taskSessionId,{taskSessionId,title:taskSessionId,status:"cancelled",revision:3,facts:{}}]));
  let snapshotError=null;
  const service=createDesktopService({principal,dispatch:async invocation=>{
    if(invocation.operation==="full.session.list")return {ok:true,result:{items:[...rows.values()],next:null}};
    const session=rows.get(invocation.input.taskSessionId);
    if(snapshotError||!session)return {ok:false,error:snapshotError??"full_unauthorized"};
    return {ok:true,result:{session,jobs:[],claims:[]}};
  }});
  const detail=async taskSessionId=>(await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:taskSessionId}})).detail;
  for(const taskSessionId of rows.keys())service.completed({principal,operation:"full.task.status",input:{taskSessionId}},{ok:true});
  assert.equal((await detail("s-a")).activity.length,1);
  assert.equal((await detail("s-b")).activity.length,1);
  assert.equal(service.forgetSession({...principal,accountId:"foreign",taskSessionId:"s-a"}),false);
  assert.equal(service.forgetSession({...principal,agentId:"foreign-agent",taskSessionId:"s-a"}),false);
  assert.equal((await detail("s-a")).activity.length,1);
  assert.equal(service.forgetSession({...principal,taskSessionId:"s-a"}),true);
  assert.equal((await detail("s-a")).activity.length,0);
  assert.equal((await detail("s-b")).activity.length,1);
  assert.equal(service.completed({principal,operation:"full.session.delete",input:{taskSessionId:"s-a"}},{ok:true,result:{acknowledged:true}}),false);
  assert.equal((await detail("s-a")).activity.length,0,"deletion completion must not recreate activity");
  rows.delete("s-a");
  const missing=await service.snapshot({consumerId:"gui-a",cursor,input:{selectedId:"s-a"}});
  assert.equal(missing.detail,null);assert.equal(missing.selectedUnavailable,true);assert.deepEqual(missing.sessions.map(row=>row.taskSessionId),["s-b"]);
  snapshotError="full_unavailable";
  await assert.rejects(detail("s-b"),{code:"full_unavailable"},"only an unauthorized/missing selection is cleared; outages stay visible");
});

const childAlive=child=>child&&child.exitCode===null&&child.signalCode===null;
async function bounded(promise,ms=5000){
  let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("fixture_deadline")),ms);})]);}
  finally{clearTimeout(timer);}
}
async function brokerFixture(t){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(process.platform==="darwin"?"/private/tmp":os.tmpdir(),"rel-gui-"))),children=[],bootstraps=[];
  const runtimeRoot=fileURLToPath(new URL("../../packages/",import.meta.url));
  const hostModule=path.join(root,"packages/full-runtime/src/host");
  const binary=path.join(root,"gui",process.platform==="win32"?"chat-relay-full-desktop.exe":"chat-relay-full-desktop");
  let broker,authority=async()=>principal,authorityCalls=0,mocked;
  t.after(async()=>{
    try{await broker?.close();}
    finally{
      try{
        await Promise.all(children.filter(childAlive).map(async child=>{const exited=once(child,"exit");child.kill();await bounded(exited,3000);}));
      }finally{
        mocked?.mock.restore();syncBuiltinESMExports();
        await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
      }
    }
  });
  await fs.mkdir(path.dirname(binary),{recursive:true});await fs.writeFile(binary,"fixture-native-binary-A\n");
  await fs.mkdir(hostModule,{recursive:true});
  await fs.copyFile(path.join(runtimeRoot,"full-runtime/src/host/presentation.mjs"),path.join(hostModule,"presentation.mjs"));
  await fs.cp(path.join(runtimeRoot,"full-contracts"),path.join(root,"packages/full-contracts"),{recursive:true});
  // Only the native launch boundary is replaced. Each launch still creates a
  // real OS child; the actual private endpoint, auth and broker lifecycle run.
  // These cases are not evidence that a native GUI rendered correctly.
  const originalSpawn=childProcess.spawn;
  mocked=t.mock.method(childProcess,"spawn",(file,args,options)=>{
    assert.equal(file,binary);assert.deepEqual(args,[]);
    const child=originalSpawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{...options,windowsHide:true});
    children.push(child);
    bootstraps.push({endpoint:options.env.RELAY_FULL_PRESENTATION_ENDPOINT,token:options.env.RELAY_FULL_PRESENTATION_TOKEN,
      epoch:options.env.RELAY_FULL_PRESENTATION_EPOCH,selection:options.env.RELAY_FULL_PRESENTATION_STATE});
    return child;
  });
  syncBuiltinESMExports();
  const host={available:true,ownerEpoch:"same-host-epoch"};
  broker=await createFullDesktopBroker({host,artifact:{executablePath:path.join(hostModule,"bootstrap.mjs")},
    sessionDirectory:path.join(root,"state"),principal,dispatch:async()=>({ok:true,result:{items:[],next:null}}),
    authorizePrincipal:async input=>{authorityCalls++;return authority(input);}});
  return {broker,host,binary,children,bootstraps,get authorityCalls(){return authorityCalls;},
    authorize(fn){authority=fn;},
    async closeWindow(){const child=children.at(-1);if(childAlive(child)){const done=once(child,"exit");child.kill();await bounded(done);}}
  };
}

test("companion reopen keeps the private host identity, checks fresh authority and never creates duplicate children",{timeout:20000},async t=>{
  const f=await brokerFixture(t);
  assert.equal(f.children.length,1);assert.equal(f.broker.status.state,"running");
  const calls=f.authorityCalls;
  assert.deepEqual(await f.broker.open({accountId:principal.accountId}),{alreadyOpen:true});
  assert.equal(f.authorityCalls,calls+1,"already-open requests still require fresh grants");
  await assert.rejects(f.broker.open({accountId:"other-owner"}),{code:"full_presentation_permission_denied"});
  assert.equal(f.authorityCalls,calls+1);assert.equal(f.children.length,1);
  f.authorize(async()=>({...principal,scopes:[]}));
  await assert.rejects(f.broker.open({accountId:principal.accountId}),{code:"full_presentation_permission_denied"});
  assert.equal(f.children.length,1);assert.equal(childAlive(f.children[0]),true);

  await f.closeWindow();assert.equal(f.broker.status.state,"closed");
  let allow;
  f.authorize(()=>new Promise(resolve=>{allow=resolve;}));
  const before=f.authorityCalls;
  const first=f.broker.open({accountId:principal.accountId}),second=f.broker.open({accountId:principal.accountId});
  assert.equal(f.authorityCalls,before+1,"concurrent same-owner requests share one launch");
  allow(principal);
  assert.deepEqual(await Promise.all([first,second]),[{alreadyOpen:false},{alreadyOpen:false}]);
  assert.equal(f.children.length,2);assert.equal(f.broker.status.pid,f.children[1].pid);
  for(const key of ["endpoint","token","epoch","selection"])assert.ok(f.bootstraps[0][key]===f.bootstraps[1][key],"same private "+key);
  assert.equal(f.host.ownerEpoch,"same-host-epoch");

  await f.closeWindow();f.authorize(async()=>principal);
  await fs.writeFile(f.binary,"fixture-native-binary-B\n");
  await assert.rejects(f.broker.open({accountId:principal.accountId}),{code:"full_invalid_gui_artifact"});
  assert.equal(f.children.length,2,"replacement bytes must not be launched");
});

test("companion close aborts a pending reopen and late authorization cannot start another child",{timeout:20000},async t=>{
  const f=await brokerFixture(t);await f.closeWindow();
  let allow;
  f.authorize(()=>new Promise(resolve=>{allow=resolve;}));
  const pending=assert.rejects(f.broker.open({accountId:principal.accountId}),{code:"full_unavailable"});
  await bounded(f.broker.close(),1000);await bounded(pending,1000);
  allow(principal);await nextTurn();
  assert.equal(f.children.length,1);assert.equal(f.broker.status.state,"closed");
  assert.equal(childAlive(f.children[0]),false);
  await assert.rejects(f.broker.open({accountId:principal.accountId}),{code:"full_unavailable"});
  assert.equal(f.children.length,1);
});
