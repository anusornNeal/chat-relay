import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {openSessionStore,STORE_SCHEMA_VERSION} from "../../packages/full-runtime/src/session/store.mjs";
import {MIGRATIONS,STORE_APPLICATION_ID} from "../../packages/full-runtime/src/session/schema.mjs";
import {startFullHost} from "../../agent/full-host.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {TerminalManager} from "../../agent/terminal-manager.mjs";

const principal={accountId:"fault-owner",agentId:"fault-agent",scopes:["read","write","terminal"]};
const fixtureEntry=fileURLToPath(new URL("./parser-exit-fixture-entry.mjs",import.meta.url));
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(read,label,timeout=10000){
  const end=performance.now()+timeout;
  while(performance.now()<end){const value=await read();if(value)return value;await pause(15);}
  throw Error("Timed out waiting for "+label);
}
async function deadline(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}
  finally{clearTimeout(timer);}
}
function schema(db){
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all().map(row=>({...row}));
}

test("REL60: real mid-migration SQL failure rolls back all earlier DDL and preserves original facts and owner",async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-migration-fault-"));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const filename=path.join(directory,"sessions.sqlite"),at="2026-11-30T00:00:00.000Z";
  let db=new DatabaseSync(filename),originalSchema;
  const facts=JSON.stringify({summary:"acknowledged v1 checkpoint",requirements:["keep original evidence"]});
  try{
    db.exec(MIGRATIONS[0]);
    db.exec("PRAGMA application_id="+STORE_APPLICATION_ID+"; PRAGMA user_version=1;");
    db.prepare("INSERT INTO sessions(id,account_id,agent_id,title,status,revision,facts,created_at,updated_at) VALUES(?,?,?,?,?,7,?,?,?)")
      .run("old-session",principal.accountId,principal.agentId,"Preserve me","active",facts,at,at);
    // A valid SQLite/v1 database with an unexpected later table. v2's index,
    // consumers table and version update execute before real v3 DDL fails.
    db.exec("CREATE TABLE workspace_revisions(fixture_marker TEXT NOT NULL);");
    db.prepare("INSERT INTO workspace_revisions VALUES(?)").run("pre-existing data must survive");
    originalSchema=schema(db);
  }finally{db.close();}
  assert.throws(()=>openSessionStore({directory,ownerEpoch:"failed-migration-owner"}),{code:"full_storage_failed"});
  db=new DatabaseSync(filename);
  try{
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check,"ok");
    assert.equal(db.prepare("PRAGMA user_version").get().user_version,1);
    assert.deepEqual(schema(db),originalSchema,"v2 DDL and version advancement must roll back with failed v3");
    const row=db.prepare("SELECT revision,facts FROM sessions WHERE id='old-session'").get();
    assert.equal(row.revision,7);assert.equal(row.facts,facts);
    assert.equal(db.prepare("SELECT fixture_marker FROM workspace_revisions").get().fixture_marker,"pre-existing data must survive");
    assert.equal(db.prepare("SELECT epoch FROM store_owner WHERE id=1").get().epoch,null);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('consumers','history_source_seq')").get().n,0);
    // Explicit fixture repair only; the product did not reset or overwrite it.
    db.exec("DROP TABLE workspace_revisions;");
  }finally{db.close();}
  const guard=new DatabaseSync(path.join(directory,"owner-guard.sqlite"));
  try{
    assert.deepEqual({...guard.prepare("SELECT active_epoch,pending_epoch FROM owner_guard WHERE id=1").get()},
      {active_epoch:null,pending_epoch:null});
  }finally{guard.close();}
  const recovered=openSessionStore({directory,ownerEpoch:"repaired-migration-owner"});
  try{
    assert.equal(recovered.schemaVersion,STORE_SCHEMA_VERSION);
    const view=recovered.snapshot({principal,taskSessionId:"old-session",consumerId:"migration-review"});
    assert.equal(view.session.revision,7);
    assert.equal(view.session.facts.summary,"acknowledged v1 checkpoint");
    assert.deepEqual(view.session.facts.requirements,["keep original evidence"]);
  }finally{recovered.close();}
  t.diagnostic(JSON.stringify({fault:"real v3 table collision after v2 migration statements",originalVersion:1,
    rolledBackSchemaAndFacts:true,ownerClaimed:false,repairedVersion:STORE_SCHEMA_VERSION,
    limit:"logical SQLite contents preserved; WAL mode/header changes are not claimed byte-identical"}));
});

test("REL60: actual parser Worker unexpected exit preserves old graph and Core controls, releases admission and recovers only on explicit retry",{timeout:75000},async t=>{
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-parser-exit-"))),repo=path.join(root,"repo");
  const releaseFile=path.join(root,"release.txt"),writerFile=path.join(root,"queued-writer.txt");
  const scheduler=new CapabilityScheduler({full:true,fileConcurrency:2,fullResourceOptions:{backgroundWorkers:1}});
  const terminals=new TerminalManager({fastExec:false});
  const writeController=new AbortController();
  let host,terminal;
  t.after(async()=>{
    writeController.abort();
    await fs.writeFile(releaseFile,"release").catch(()=>{});
    await host?.request("full.test.release",{}).catch(()=>{});
    await host?.dispose();
    if(terminal)await terminals.kill(terminal.sessionId);
    terminals.close();await fs.rm(root,{recursive:true,force:true});
  });
  await fs.mkdir(repo);
  git(repo,"init","-b","main");git(repo,"config","user.email","fixture@example.test");git(repo,"config","user.name","Relay fixture");
  await fs.writeFile(path.join(repo,"source.ts"),"export const beforeCrash=1;\n");
  git(repo,"add",".");git(repo,"commit","-m","parser fault fixture");
  host=await startFullHost({optIn:true,artifact:{artifactId:"c".repeat(64),executablePath:fixtureEntry,capabilities:["full.test"]},
    coreRunnerId:randomUUID(),configuration:{repo,baseCommit:git(repo,"rev-parse","HEAD"),sessionDirectory:path.join(root,"state")}});
  const first=await host.request("full.test.observe"),owner={accountId:principal.accountId,agentId:principal.agentId,taskSessionId:first.taskSessionId};
  const options=mode=>({owner,ownerEpoch:host.ownerEpoch,attemptId:randomUUID(),
    claims:[{key:"workspace:"+first.workspaceId,mode}],priority:mode==="read"?"background":"interactive",
    dependenciesReady:true,...(mode==="write"?{signal:writeController.signal}:{})});
  const refresh=()=>scheduler.runFull("fs.read",()=>host.request("full.test.refresh",{},{timeoutMs:20000,waitForSettlement:true}),options("read"));
  assert.equal((await refresh()).published,true);
  const baseline=await host.request("full.test.observe"),revision=baseline.graph.revision;
  assert.equal(baseline.createdWorkers,1,"default parser must create an actual Worker");
  assert.equal((await host.request("full.test.lookup",{query:"beforeCrash"})).results.length,1);

  const quoted=releaseFile.replaceAll("'","''");
  const command=process.platform==="win32"
    ? "Write-Output PARSER_CONTROL_READY; while (-not (Test-Path -LiteralPath '"+quoted+"')) { Start-Sleep -Milliseconds 50 }; Write-Output PARSER_CONTROL_DONE"
    : "printf PARSER_CONTROL_READY; while [ ! -f '"+releaseFile.replaceAll("'","'\\''")+"' ]; do sleep 0.05; done; printf PARSER_CONTROL_DONE";
  terminal=terminals.start(command,root);
  await eventually(async()=>{
    const page=await terminals.readWithWait(terminal.sessionId,0,8192);
    const output=page.chunks.map(c=>c.text).join("");
    if(/PARSER_CONTROL_READY/.test(output))return true;
    if(page.status!=="running"&&!page.outputDraining)throw Error("Core terminal exited before ready: "+JSON.stringify({status:page.status,exitCode:page.exitCode,output:output.slice(-1000)}));
    return false;
  },"Core terminal ready",30000);
  await fs.writeFile(path.join(repo,"source.ts"),"export const afterCrash=2;\n");
  await host.request("full.test.arm");
  const crashing=refresh();crashing.catch(()=>{});
  const inFlight=await eventually(async()=>{const value=await host.request("full.test.observe");return value.acceptedRequest>0&&value;},"real parser request barrier");
  assert.equal(inFlight.active,true);
  assert.equal(inFlight.createdWorkers,2);
  assert.ok(inFlight.messagePorts>baseline.messagePorts);
  assert.ok(inFlight.durableRevision.generation>revision.generation);
  assert.deepEqual(inFlight.graph.revision,revision);

  let wrote=false;
  const writer=scheduler.runFull("fs.write",async()=>{wrote=true;await fs.writeFile(writerFile,"admission released after parser exit");},options("write"));
  writer.catch(()=>{});
  await eventually(()=>scheduler.snapshot().fullResources.pending===1,"opposing workspace writer queued");
  assert.equal(wrote,false);
  const started=performance.now();
  const control=await deadline(scheduler.run("terminal.read",()=>terminals.readWithWait(terminal.sessionId,0,8192)),3000,"Core control starved by parser");
  const live=await deadline(host.request("full.test.observe"),3000,"Full host control starved by parser");
  const controlMs=performance.now()-started;
  assert.equal(control.status,"running");assert.equal(live.pid,baseline.pid);assert.equal(live.ownerEpoch,baseline.ownerEpoch);
  await host.request("full.test.release");
  const failed=await crashing;
  assert.equal(failed.published,false);
  assert.equal(failed.graph.error,"full_graph_parser_exited");
  assert.deepEqual(failed.graph.revision,revision);
  await deadline(writer,3000,"workspace reservation not released after known parser exit");
  assert.equal(await fs.readFile(writerFile,"utf8"),"admission released after parser exit");
  await eventually(()=>scheduler.snapshot().fullResources.active===0&&scheduler.snapshot().fullResources.pending===0,"admission idle");
  const after=await eventually(async()=>{const value=await host.request("full.test.observe");return value.messagePorts===baseline.messagePorts&&value;},"crashed Worker resources closed");
  assert.equal(after.graph.state,"stale");assert.deepEqual(after.graph.revision,revision);
  assert.equal(after.pid,baseline.pid);assert.equal(after.ownerEpoch,baseline.ownerEpoch);
  assert.equal(after.facts.summary,"durable before parser exit");
  assert.equal(after.workerExits.filter(row=>row.code===73).length,1);
  assert.equal(after.createdWorkers,2,"no automatic parse replay or replacement Worker");
  const stale=await host.request("full.test.lookup",{query:"beforeCrash"});
  assert.equal(stale.state,"stale");assert.equal(stale.results.length,1);
  assert.equal((await host.request("full.test.lookup",{query:"afterCrash"})).results.length,0);
  assert.equal((await refresh()).published,true);
  const resumed=await host.request("full.test.observe");
  assert.equal(resumed.createdWorkers,3,"only the explicit refresh starts a replacement Worker");
  assert.deepEqual(resumed.graph.revision,resumed.durableRevision);
  assert.equal((await host.request("full.test.lookup",{query:"afterCrash"})).results.length,1);
  await fs.writeFile(releaseFile,"release");
  const completed=await eventually(async()=>{const value=await terminals.readWithWait(terminal.sessionId,0,8192);return value.status==="exited"&&value;},"Core terminal normal completion");
  assert.equal(completed.exitCode,0);
  t.diagnostic(JSON.stringify({platform:process.platform,scope:"actual Core scheduler/terminal and production default parser in supervised fixture host",
    workerExitCode:73,acceptedParseRequest:inFlight.acceptedRequest,controlMs,sameHostPid:after.pid===baseline.pid,
    preservedGraphGeneration:revision.generation,explicitRetryGeneration:resumed.graph.revision.generation,
    activeReservations:scheduler.snapshot().fullResources.active,legacyTerminalExit:completed.exitCode}));
});
