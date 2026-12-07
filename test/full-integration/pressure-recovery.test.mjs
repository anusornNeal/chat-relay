import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {setImmediate as yieldTurn} from "node:timers/promises";
import {startFullHost} from "../../agent/full-host.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {TerminalManager} from "../../agent/terminal-manager.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {createDesktopService} from "../../agent/full-desktop-broker.mjs";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const fixtureEntry=fileURLToPath(new URL("./pressure-fixture-entry.mjs",import.meta.url));
const productionEntry=fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url));
const principal={accountId:"pressure-owner",agentId:"pressure-agent",scopes:["read","write","terminal"]};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
async function eventually(read,{timeout=10000,label="condition"}={}){
  const deadline=performance.now()+timeout;
  while(performance.now()<deadline){const result=await read();if(result)return result;await sleep(15);}
  throw Error("Timed out waiting for "+label);
}
async function deadline(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}
  finally{clearTimeout(timer);}
}
const invocation=(operation,input)=>createAuthorizedFullInvocation({operation,input},principal);
async function call(runtime,operation,input){
  const response=await runtime.dispatch(invocation(operation,input));
  assert.equal(response.ok,true,JSON.stringify(response));
  return response.result;
}
function moduleText(index,count,version){
  const next=(index+1)%count,wide=(index+32)%count;
  return "import {v"+next+"} from './m"+next+"';\n"+
    "import {v"+wide+"} from './m"+wide+"';\n"+
    "export const v"+index+" = "+version+"; // marker_"+version+"\n"+
    "export function read"+index+"(){return v"+next+"+v"+wide+";}\n";
}
async function writeModules(repo,count,version){
  // Bounded filesystem pressure; do not create a thousand concurrent writes.
  for(let offset=0;offset<count;offset+=16){
    await Promise.all(Array.from({length:Math.min(16,count-offset)},(_,n)=>
      fs.writeFile(path.join(repo,"m"+(offset+n)+".ts"),moduleText(offset+n,count,version))));
  }
}
async function connect(bootstrap,consumerId){
  const socket=net.createConnection(bootstrap.endpoint),messages=[];
  socket.on("error",()=>{});
  await once(socket,"connect");
  let buffer="";
  socket.setEncoding("utf8");
  socket.on("data",chunk=>{
    buffer+=chunk;
    for(;;){
      const end=buffer.indexOf("\n");if(end<0)break;
      messages.push(JSON.parse(buffer.slice(0,end)));buffer=buffer.slice(end+1);
      if(messages.length>64)messages.shift();
    }
  });
  const send=value=>socket.write(JSON.stringify(value)+"\n");
  const next=predicate=>eventually(()=>{
    const index=messages.findIndex(predicate);return index<0?null:messages.splice(index,1)[0];
  },{label:"presentation frame"});
  send({kind:"authenticate",ownerEpoch:bootstrap.ownerEpoch,token:bootstrap.token,consumerId});
  await next(value=>value.kind==="authenticated");
  return {socket,send,next};
}

test("REL52/53: real child indexing/AST cancellation preserves revisions and Core terminal control under managed pressure",{timeout:90000},async t=>{
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-pressure-"))),repo=path.join(root,"repo");
  const count=1024;
  let memoryPressure=false,host,production,terminal;
  const scheduler=new CapabilityScheduler({full:true,fileConcurrency:1,fullResourceOptions:{
    backgroundWorkers:1,sampleMs:1000,samplePressure:()=>({memoryPressure})
  }});
  const terminals=new TerminalManager({fastExec:false}),releaseFile=path.join(root,"release.txt");
  t.after(async()=>{
    memoryPressure=false;
    await fs.writeFile(releaseFile,"release").catch(()=>{});
    await host?.request("full.test.release",{}).catch(()=>{});
    await production?.dispose();await host?.dispose();
    if(terminal)await terminals.kill(terminal.sessionId);
    terminals.close();await fs.rm(root,{recursive:true,force:true});
  });
  await fs.mkdir(repo);
  git(repo,"init","-b","main");git(repo,"config","user.email","fixture@example.test");git(repo,"config","user.name","Relay fixture");
  await writeModules(repo,count,1);git(repo,"add",".");git(repo,"commit","-m","bounded graph fixture");
  host=await startFullHost({optIn:true,artifact:{artifactId:"a".repeat(64),executablePath:fixtureEntry,capabilities:["full.test"]},
    coreRunnerId:randomUUID(),configuration:{sessionDirectory:path.join(root,"state"),repo,baseCommit:git(repo,"rev-parse","HEAD")}});
  let observed=await host.request("full.test.observe"),taskSessionId=observed.taskSessionId;
  const idleMessagePorts=observed.messagePorts;
  const owner={accountId:principal.accountId,agentId:principal.agentId,taskSessionId};
  const options=(signal,key="workspace:"+observed.workspaceId)=>({
    owner,ownerEpoch:host.ownerEpoch,attemptId:randomUUID(),claims:[{key,mode:"read"}],
    priority:"background",dependenciesReady:true,signal
  });
  const refresh=signal=>scheduler.runFull("fs.read",()=>host.request("full.test.refresh",{},{
    timeoutMs:20000,signal,waitForSettlement:true
  }),options(signal));
  const initial=await refresh();
  assert.equal(initial.published,true,JSON.stringify(initial));
  observed=await host.request("full.test.observe");
  assert.equal(observed.files.stats.files,count);
  const originalRevision=observed.durableRevision;
  assert.equal(observed.facts.summary,"durable fixture checkpoint");

  const quoted=releaseFile.replaceAll("'","''");
  const command=process.platform==="win32"
    ? "Write-Output PRESSURE_CONTROL_READY; while (-not (Test-Path -LiteralPath '"+quoted+"')) { Start-Sleep -Milliseconds 50 }; Write-Output PRESSURE_CONTROL_DONE"
    : "printf PRESSURE_CONTROL_READY; while [ ! -f '"+releaseFile.replaceAll("'","'\\''")+"' ]; do sleep 0.05; done; printf PRESSURE_CONTROL_DONE";
  terminal=terminals.start(command,root);
  await eventually(async()=>/PRESSURE_CONTROL_READY/.test((await terminals.readWithWait(terminal.sessionId,0,8192)).chunks.map(c=>c.text).join("")),
    {label:"real legacy terminal ready"});
  let maxControlMs=0;
  async function control(){
    const started=performance.now();
    const read=await deadline(scheduler.run("terminal.read",()=>terminals.readWithWait(terminal.sessionId,0,8192)),1500,"Core control blocked by index/parser");
    assert.equal(read.status,"running");
    assert.match(read.chunks.map(c=>c.text).join(""),/PRESSURE_CONTROL_READY/);
    const health=await deadline(host.request("full.test.observe"),1500,"Full host control blocked by index/parser");
    maxControlMs=Math.max(maxControlMs,performance.now()-started);
    return health;
  }
  await writeModules(repo,count,2);

  // Stop after at least two real index chunks (64 files), then inject a
  // pressure sample through the existing provider contract, not OS exhaustion.
  await host.request("full.test.arm",{stage:"index",after:3});
  const pressured=refresh();
  pressured.catch(()=>{}); // Keep cleanup failures handled until the explicit assertion below.
  observed=await eventually(async()=>{const state=await host.request("full.test.observe");return state.gate==="index"&&state;},{label:"mid-index barrier"});
  assert.equal(observed.checks.index,3);
  assert.equal(observed.files.state,"rebuilding");
  assert.deepEqual(observed.durableRevision,originalRevision);
  memoryPressure=true;
  await eventually(()=>scheduler.snapshot().fullResources.pressure,{label:"Core coarse pressure sample"});
  let queuedRan=false;
  const queuedController=new AbortController();
  const queued=scheduler.runFull("fs.read",()=>{queuedRan=true;},options(queuedController.signal,"workspace:queued"));
  const queuedResult=queued.catch(error=>error.code);
  await control();
  assert.equal(scheduler.snapshot().fullResources.pending,1);
  queuedController.abort();
  assert.equal(await queuedResult,"full_cancelled_before_start");
  assert.equal(queuedRan,false);
  await host.request("full.test.release",{pressure:true});
  const pressureResult=await pressured;
  assert.equal(pressureResult.files.error,"full_index_resource_pressure");
  assert.equal(pressureResult.published,false);
  observed=await host.request("full.test.observe");
  assert.deepEqual(observed.durableRevision,originalRevision);
  assert.equal(observed.facts.summary,"durable fixture checkpoint");
  assert.equal((await host.request("full.test.search",{query:"marker_1"})).state,"stale");
  memoryPressure=false;
  await host.request("full.test.release",{pressure:false});

  // A queued refresh wakes the demand-driven sampler after pressure clears.
  await host.request("full.test.arm",{stage:"index",after:3});
  const indexController=new AbortController();
  const indexCancelled=refresh(indexController.signal).catch(error=>error.code);
  await eventually(async()=>{const state=await host.request("full.test.observe");return state.gate==="index"&&state;},{label:"index cancellation barrier"});
  await control();indexController.abort();
  assert.equal(await indexCancelled,"full_outcome_unknown");
  observed=await host.request("full.test.observe");
  assert.equal(observed.active,false);
  assert.equal(observed.lastResult.files.error,"full_index_cancelled");
  assert.deepEqual(observed.durableRevision,originalRevision);
  await eventually(()=>scheduler.snapshot().fullResources.active===0&&scheduler.snapshot().fullResources.pending===0,{label:"index reservation release"});

  // Index publication is authoritative independently of its disposable AST
  // cache. Cancel after one real Worker chunk has parsed, while the next chunk
  // is held at the existing pressure checkpoint.
  await host.request("full.test.arm",{stage:"graph",after:2});
  const graphController=new AbortController();
  const graphCancelled=refresh(graphController.signal).catch(error=>error.code);
  observed=await eventually(async()=>{const state=await host.request("full.test.observe");return state.gate==="graph"&&state;},{label:"real parser Worker barrier"});
  assert.equal(observed.checks.graph,2);
  assert.ok(observed.messagePorts>idleMessagePorts,"actual parser Worker must be alive before cancel");
  assert.ok(observed.durableRevision.generation>originalRevision.generation);
  await control();graphController.abort();
  assert.equal(await graphCancelled,"full_outcome_unknown");
  observed=await host.request("full.test.observe");
  assert.equal(observed.lastResult.graph.error,"full_graph_cancelled");
  assert.equal(observed.graph.state,"stale");
  assert.equal(observed.graph.revision.generation,originalRevision.generation);
  assert.equal(observed.facts.summary,"durable fixture checkpoint");
  assert.equal((await host.request("full.test.search",{query:"marker_2"})).state,"current");
  await eventually(async()=>{const state=await host.request("full.test.observe");return state.messagePorts===idleMessagePorts;},{label:"parser Worker termination"});
  await eventually(()=>scheduler.snapshot().fullResources.active===0,{label:"parser reservation release"});

  await host.request("full.test.release",{pressure:false});
  const resumed=await refresh();
  assert.equal(resumed.published,true,JSON.stringify(resumed));
  const small=await host.request("full.test.dependencies",{files:["m0.ts"],direction:"dependencies",depth:10,maxNodes:8,maxEdges:16});
  assert.equal(small.truncated,true);assert.ok(small.continuation);
  assert.equal(new Set(small.nodes.map(row=>row.file)).size,small.nodes.length);
  const refined=await host.request("full.test.dependencies",{files:["m0.ts"],direction:"dependencies",depth:2,maxNodes:32,maxEdges:48});
  assert.ok(refined.nodes.some(row=>row.file==="m1.ts"));
  assert.ok(refined.edges.some(edge=>edge.from==="m0.ts"&&edge.to==="m32.ts"));
  const ports=(await host.request("full.test.observe")).messagePorts;
  assert.equal(ports,idleMessagePorts);
  await host.dispose();host=null;

  // Exercise the same large repository through the unchanged production
  // bootstrap, Core workspace broker and typed remote dispatcher as well.
  const artifact={artifactId:"b".repeat(64),executablePath:productionEntry,
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.intelligence"]};
  production=await startRemoteFull({agentId:principal.agentId,bootstrap:{artifact,headless:true,coreRunnerId:randomUUID(),sessionDirectory:path.join(root,"production-state")},
    workspaceBroker:{git:new GitWorktreeManager([repo]),roots:()=>[repo],scheduler}});
  const created=await call(production,"full.session.ensure",{intent:"create",idempotencyKey:"production-large",title:"Large graph"});
  const productionId=created.session.taskSessionId;
  await call(production,"full.workspace.ensure",{taskSessionId:productionId,kind:"git",mode:"main",repoPath:repo});
  const productionRefresh=call(production,"full.intelligence.refresh",{taskSessionId:productionId});
  productionRefresh.catch(()=>{});
  await deadline(production.host.request("full.host.health"),1500,"production host health starved");
  const productionResult=await productionRefresh;
  assert.equal(productionResult.published,true,JSON.stringify(productionResult));
  assert.equal(productionResult.files.stats.files,count);
  const bounded=await call(production,"full.intelligence.dependencies",{taskSessionId:productionId,files:["m0.ts"],direction:"dependencies",depth:4});
  assert.ok(bounded.nodes.length<=32&&bounded.edges.length<=48);
  assert.equal(bounded.truncated,true);assert.ok(bounded.continuation);
  await fs.writeFile(releaseFile,"release");
  const exited=await eventually(async()=>{const state=await terminals.readWithWait(terminal.sessionId,0,8192);return state.status==="exited"&&state;},{label:"legacy terminal normal completion"});
  assert.equal(exited.exitCode,0);
  t.diagnostic(JSON.stringify({scope:"Windows/local integration, deterministic pressure sample",files:count,indexReadBeforeCancelAtLeast:64,
    realParserChunksBeforeCancelAtLeast:1,baselineGeneration:originalRevision.generation,maxControlMs,
    managedReservations:scheduler.snapshot().fullResources.active,productionLargeGraph:true,legacyTerminalExit:exited.exitCode}));
});

test("REL57: actual Core journal survives diagnostic observer failure and slow presentation flood with explicit old-cursor recovery",{timeout:45000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-diagnostic-stress-"));
  const scheduler=new CapabilityScheduler({full:true});
  let failObserver=false,observerFailures=0,failSnapshot=false,runtime,endpoint;
  const clients=[];
  const diagnosticScheduler={fullAdmission:{
    observeResources:()=>scheduler.fullAdmission.observeResources(),
    snapshot:options=>{
      if(failObserver&&options?.owner){observerFailures++;throw Error("fixture optional observer unavailable");}
      return scheduler.fullAdmission.snapshot(options);
    }
  }};
  t.after(async()=>{for(const client of clients)client.socket.destroy();await endpoint?.close();await runtime?.dispose();await fs.rm(root,{recursive:true,force:true});});
  // Seed an explicitly UNKNOWN fixture evidence record through the real
  // store. Retention must preserve it; no test-authored record is a QA PASS.
  const seed=openSessionStore({directory:path.join(root,"state"),ownerEpoch:"seed-epoch"});
  let seeded,evidence;
  try{
    seeded=seed.ensure({principal,intent:"create",idempotencyKey:"diagnostic-stress",title:"Diagnostic stress"});
    evidence={evidenceId:"preserved-evidence",taskSessionId:seeded.session.taskSessionId,checkId:"not-executed",kind:"static",outcome:"unknown",
      sourceRef:"fixture:preexisting-unverified-evidence",observedAt:new Date().toISOString(),
      revision:{workspaceId:"fixture-workspace",generation:1,fingerprint:"sha256:"+"0".repeat(64),coverage:"partial"}};
    seed.checkpoint({principal,taskSessionId:seeded.session.taskSessionId,expectedRevision:seeded.session.revision,facts:{evidence:[evidence]}});
  }finally{seed.close();}
  const artifact={artifactId:"c".repeat(64),executablePath:productionEntry,capabilities:["full.host","full.sessions","full.diagnostics"]};
  runtime=await startRemoteFull({agentId:principal.agentId,bootstrap:{artifact,headless:true,coreRunnerId:randomUUID(),sessionDirectory:path.join(root,"state")},
    workspaceBroker:{scheduler:diagnosticScheduler}});
  const created=await call(runtime,"full.session.ensure",{intent:"resume",taskSessionId:seeded.session.taskSessionId,idempotencyKey:"diagnostic-resume"});
  const taskSessionId=created.session.taskSessionId;
  await call(runtime,"full.diagnostics.mode",{taskSessionId,mode:"debug",confirmed:true,durationMs:30000});
  const before=await call(runtime,"full.diagnostics.snapshot",{taskSessionId});
  const service=createDesktopService({principal,dispatch:request=>runtime.dispatch(request),authorizePrincipal:async()=>principal});
  endpoint=await createPresentationEndpoint({ownerEpoch:runtime.host.ownerEpoch,directory:path.join(root,"presentation"),
    snapshot:context=>{if(failSnapshot)throw Object.assign(Error("fixture optional snapshot unavailable"),{code:"full_fixture_snapshot_unavailable"});return service.snapshot(context);},
    command:service.command});
  const boot=endpoint.bootstrap,consumerId="slow-diagnostic-gui";
  const slow=await connect(boot,consumerId);clients.push(slow);
  const staleCursor={consumerId,producerEpoch:boot.ownerEpoch,sequence:0};
  slow.send({kind:"subscribe",ownerEpoch:boot.ownerEpoch,requestId:"slow-subscribe",cursor:staleCursor});
  await slow.next(value=>value.kind==="subscribed");slow.socket.pause();

  const floodCount=8192;
  const flood=(async()=>{
    for(let offset=0;offset<floodCount;offset+=64){
      for(let i=offset;i<Math.min(floodCount,offset+64);i++)endpoint.publish({
        type:"activity.progress",requestId:"flood-"+i,taskSessionId,at:new Date().toISOString(),action:"full.session.snapshot"
      });
      await yieldTurn();
    }
  })();
  const snapshotCalls=(async()=>{
    for(let round=0;round<16;round++)await Promise.all(Array.from({length:8},()=>call(runtime,"full.session.snapshot",{taskSessionId})));
  })();
  flood.catch(()=>{});snapshotCalls.catch(()=>{});
  const checkpointStart=performance.now();
  const saved=await deadline(call(runtime,"full.task.checkpoint",{taskSessionId,expectedRevision:created.session.revision,
    facts:{summary:"durable after slow consumer",blockers:["preserve authoritative evidence"]}}),5000,"slow subscriber blocked durable result");
  const checkpointMs=performance.now()-checkpointStart;
  await Promise.all([flood,snapshotCalls]);
  assert.equal(saved.acknowledged,true);

  // Production has no optional diagnostics write sink. Throw from the
  // optional observer instead: startRemoteFull must preserve the already
  // durable result and not manufacture a diagnostic or a second task journal.
  failObserver=true;
  const savedAgain=await call(runtime,"full.task.checkpoint",{taskSessionId,expectedRevision:saved.revision,
    facts:{summary:"durable despite observer failure",blockers:["preserve authoritative evidence"]}});
  failObserver=false;
  assert.ok(observerFailures>0,"the optional observer failure must actually occur");
  assert.equal(savedAgain.acknowledged,true);
  slow.socket.destroy();
  // Also exercise a disconnected optional write target while Core remains up.
  endpoint.publish({type:"activity.progress",requestId:"after-disconnect",taskSessionId,at:new Date().toISOString()});
  const recovered=await call(runtime,"full.diagnostics.snapshot",{taskSessionId,cursor:before.activity.cursor});
  assert.equal(recovered.activity.gap,true);
  assert.ok(recovered.activity.counters.dropped>0);
  assert.ok(recovered.activity.events.length<=32);
  assert.equal(recovered.task.revision,savedAgain.revision);
  assert.equal(recovered.gates.recordedEvidence,1);
  assert.ok(recovered.activity.events.every(event=>event.timing?.source==="monotonic-local"));
  const durable=await call(runtime,"full.session.snapshot",{taskSessionId});
  assert.equal(durable.session.facts.summary,"durable despite observer failure");
  assert.deepEqual(durable.session.facts.blockers,["preserve authoritative evidence"]);
  assert.deepEqual(durable.session.facts.evidence,[evidence]);

  const fresh=await connect(boot,consumerId);clients.push(fresh);
  fresh.send({kind:"subscribe",ownerEpoch:boot.ownerEpoch,requestId:"recover-subscribe",cursor:staleCursor});
  await fresh.next(value=>value.kind==="subscribed");
  const events=await fresh.next(value=>value.kind==="events");
  assert.equal(events.gap,true);assert.ok(events.events.length<=24);
  failSnapshot=true;
  fresh.send({kind:"snapshot",ownerEpoch:boot.ownerEpoch,requestId:"snapshot-failed",input:{selectedId:taskSessionId}});
  const failed=await fresh.next(value=>value.requestId==="snapshot-failed");
  assert.equal(failed.ok,false);assert.equal(failed.error,"full_fixture_snapshot_unavailable");
  assert.equal((await call(runtime,"full.session.snapshot",{taskSessionId})).session.revision,savedAgain.revision);
  failSnapshot=false;
  fresh.send({kind:"snapshot",ownerEpoch:boot.ownerEpoch,requestId:"snapshot-recovered",input:{selectedId:taskSessionId}});
  const snapshot=await fresh.next(value=>value.requestId==="snapshot-recovered");
  assert.equal(snapshot.ok,true);
  assert.equal(snapshot.value.detail.taskSessionId,taskSessionId);
  assert.equal(snapshot.value.detail.summary,"durable despite observer failure");
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot))<=65536);
  t.diagnostic(JSON.stringify({scope:"actual local production Core/SQLite/IPC, fixture slow client and observer fault",
    floodCount,actualSessionReads:128,observerFailures,checkpointMs,retainedDiagnosticEvents:recovered.activity.events.length,
    droppedDiagnosticEvents:recovered.activity.counters.dropped,oldPresentationCursorGap:events.gap,durableRevision:savedAgain.revision,
    preservedEvidence:durable.session.facts.evidence.length,evidenceOutcome:durable.session.facts.evidence[0].outcome}));
});
