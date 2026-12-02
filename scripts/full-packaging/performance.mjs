import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {randomUUID,generateKeyPairSync,sign,createHash} from "node:crypto";
import {fileURLToPath,pathToFileURL} from "node:url";
import {performance} from "node:perf_hooks";
import {DatabaseSync} from "node:sqlite";
import {provisionOperatorFixture} from "../../test/operator-fixture.mjs";
import {fullStateDirectory,supportedFullNode} from "../../cli/full-launch.mjs";
import {processTreeSnapshot,compareProcessSnapshots,remainingProcessIdentities,distribution} from "./performance-processes.mjs";
import {captureWindowsFixtureTree,stopWindowsFixtureTree} from "./performance-teardown.mjs";

const repo=fileURLToPath(new URL("../../",import.meta.url));
const args=process.argv.slice(2);
const candidate=path.resolve(args.shift()||"");
const option=name=>{const index=args.indexOf(name);return index===-1?null:args[index+1];};
const guiArgument=option("--gui"),guiCandidate=guiArgument?path.resolve(guiArgument):null;
const outputArgument=option("--output"),output=outputArgument?path.resolve(outputArgument):null;
const taskContextWorkflow=args.includes("--task-context-workflow");
const codingWorkflow=taskContextWorkflow||args.includes("--coding-workflow");
const idleMs=Number(option("--idle-ms")??(codingWorkflow?2000:5000)),samples=Number(option("--samples")??(codingWorkflow?20:40));
const trials=Number(option("--trials")??7),transport=option("--transport")??(codingWorkflow?"mcp":"relay");
assert.ok(Number.isSafeInteger(trials)&&trials>=3&&trials<=20,"3–20 workflow trials required");
assert.ok(["mcp","relay"].includes(transport),"transport must be mcp or relay");
assert.ok(supportedFullNode(),"supported Node baseline required");
if(guiCandidate)assert.equal(process.platform,"win32","GUI process identity observation is currently available only on Windows");
assert.ok(Number.isSafeInteger(idleMs)&&idleMs>=2000&&idleMs<=60000,"idle window must be 2–60 seconds");
assert.ok(Number.isSafeInteger(samples)&&samples>=20&&samples<=200,"sample count must be 20–200");
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=child=>child&&child.exitCode===null&&child.signalCode===null;
function observedGui(snapshot,{wait=false,expected=null}={}){
  const matches=snapshot.processes.filter(row=>row.imageName?.toLowerCase()==="chat-relay-full-desktop.exe");
  if(wait&&matches.length===0)return null;
  assert.equal(matches.length,1,"exactly one native GUI descendant must remain alive");
  const row=matches[0];
  assert.ok(typeof row.birth==="string"&&row.birth.length>0,"GUI process birth identity required");
  const identity={pid:row.pid,birth:row.birth,imageName:row.imageName.toLowerCase()};
  if(expected)assert.deepEqual(identity,expected,"the same GUI process must survive the complete measurement");
  return identity;
}
async function waitFor(label,work,ms=45000){
  const end=performance.now()+ms;
  let last;
  while(performance.now()<end){
    try{const value=await work();if(value)return value;}catch(error){if(error.fatal)throw error;last=error;}
    await delay(250);
  }
  throw new Error(label+" timed out"+(last?": "+last.message:""));
}
async function port(){
  const server=net.createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const value=server.address().port;await new Promise(resolve=>server.close(resolve));return value;
}
async function stopFixtureTree(child,expectedRoot=null){
  if(!child)return {ok:true,notStarted:true};
  if(process.platform==="win32"){
    if(!alive(child))return {ok:false,unknownCount:1,reason:"original-root-exited-before-ownership-capture"};
    const ownership=await captureWindowsFixtureTree(child,expectedRoot);
    return stopWindowsFixtureTree(ownership);
  }
  if(alive(child))child.kill("SIGTERM");
  return {ok:true,method:"owned-child-signal"};
}
const scratch=path.resolve(option("--runtime-root")??path.join(repo,".workspace","benchmarks"));
await fs.mkdir(scratch,{recursive:true});
const root=await fs.mkdtemp(path.join(scratch,"p-"));
// An identical fixture-only entry adapter lets parent IPC request the existing
// SIGTERM lifecycle for Lite as well as Full; production CLI is unchanged.
const entry=path.join(root,"runner-entry.mjs"),cli=path.join(repo,"scripts/full-packaging/fixture-remote.mjs");
await fs.writeFile(entry,"process.argv.splice(1,1,"+JSON.stringify(cli)+");\n"+
  "process.once('disconnect',()=>process.emit('SIGTERM'));\n"+
  "await import("+JSON.stringify(pathToFileURL(cli).href)+");\n");
const allowed=path.join(root,"fixture");
const env={...process.env,WRANGLER_SEND_METRICS:"false",CI:"1",TEST_ADMIN_TOKEN:"test-admin"};
delete env.CHAT_RELAY_FULL_BOOTSTRAP;
process.env.TEST_ADMIN_TOKEN="test-admin";
let worker,runner,dbFile,report,clean=true;
let measuredIdentities=[],workerIdentities=[],managedRootIdentity=null,workerRootIdentity=null;
const cleanup={managedRunners:0,storeOwnersReleased:0,remainingManagedProcesses:0,unknownManagedProcesses:0,workerStopped:false,remainingWorkerProcesses:null,unknownWorkerProcesses:null,fixtureRemoved:false,managedFallback:null,workerStop:null,managedStops:[],managedIdentityChecks:[]};
const rows=[];
let currentStep="fixture-setup",currentVariant=null,currentLaunch=null,lastRefresh=null,measurementFailed=false;
const safeCode=value=>typeof value==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value)?value:null;
function recordFailure(error){
  report??={kind:codingWorkflow?"real-loopback-coding-e2e":"real-loopback-cli-full-performance",version:codingWorkflow?2:1,transport,createdAt:new Date().toISOString(),incomplete:true,rows};
  // A later cleanup attempt must not replace the first measurement failure.
  report.failure??={variant:currentVariant,launch:currentLaunch,step:currentStep,errorName:safeCode(error.name),errorCode:safeCode(error.code),refresh:lastRefresh};
}
function refreshEvidence(value,depth=0){
  if(value===null||typeof value==="boolean"||typeof value==="number"&&Number.isFinite(value))return value;
  if(typeof value==="string")return safeCode(value)??"[redacted]";
  if(Array.isArray(value))return {omittedArrayItems:value.length};
  if(!value||typeof value!=="object"||depth>=4)return "[omitted]";
  const allowed=new Set(["published","error","reason","code","state","coverage","generation","sourceGeneration","files","graph","revision","baselineRevision","stats","counts","scanned","indexed","reused","parsedFiles","symbols","edges","unsupported","parsed","omitted","read","whole","skipped","bytes","fileCount","symbolCount","edgeCount","durationMs","cancelled","limited","truncated","fingerprint","freshness","maxFiles","maxBytes","timeoutMs"]);
  const out={};for(const [key,item] of Object.entries(value))if(allowed.has(key))out[key]=refreshEvidence(item,depth+1);
  if(depth===0&&JSON.stringify(out).length>4096)return {evidenceTruncated:true,published:typeof value.published==="boolean"?value.published:null,
    files:{published:typeof value.files?.published==="boolean"?value.files.published:null,error:safeCode(value.files?.error),code:safeCode(value.files?.error?.code)},
    graph:{published:typeof value.graph?.published==="boolean"?value.graph.published:null,error:safeCode(value.graph?.error),code:safeCode(value.graph?.error?.code)}};
  return out;
}
const {privateKey,publicKey}=generateKeyPairSync("ed25519");
const trustedKeys={fixture:publicKey.export({type:"spki",format:"pem"})};
async function signedFixture(directory,expectedMode){
  const raw=JSON.parse(await fs.readFile(path.join(directory,"manifest.unsigned.json"),"utf8"));
  assert.equal(raw.metadata.mode,expectedMode);assert.equal(raw.platform,process.platform);assert.equal(raw.arch,process.arch);
  if(codingWorkflow&&!raw.capabilities.includes("full.intelligence"))throw Error("Retired intelligence benchmark requires an older extended artifact; use the default Core-first performance comparison.");
  const payload=Buffer.from(JSON.stringify(raw)),source=path.join(root,"source-"+expectedMode);
  await fs.mkdir(source);
  await fs.writeFile(path.join(source,"manifest.json"),JSON.stringify({keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,privateKey).toString("base64")}));
  await fs.copyFile(path.join(directory,"artifact.tar"),path.join(source,"artifact.tar"));
  return {raw,source,archiveSha256:createHash("sha256").update(await fs.readFile(path.join(directory,"artifact.tar"))).digest("hex")};
}
async function stopRunner(){
  const exiting=runner,hadStore=!!dbFile,wasMeasured=measuredIdentities.length>0;
  let storeOwnerReleased=null,identityObservationError=null;
  if(exiting){
    if(alive(exiting))try{
      const beforeStop=await processTreeSnapshot(exiting.pid);
      const rootIdentity=beforeStop.processes.find(row=>row.pid===exiting.pid);
      assert.ok(rootIdentity?.birth,"managed pre-stop root identity required");
      if(managedRootIdentity)assert.equal(rootIdentity.birth,managedRootIdentity.birth,"managed root changed before stop");
      managedRootIdentity={pid:rootIdentity.pid,birth:rootIdentity.birth};
      measuredIdentities=[...new Map([...measuredIdentities,...beforeStop.processes.map(({pid,birth})=>({pid,birth}))].map(row=>[row.pid+":"+row.birth,row])).values()];
    }catch(error){clean=false;identityObservationError=safeCode(error.code)??"pre-stop-identity-observation-failed";}
    if(alive(exiting)){
      if(exiting.connected)exiting.disconnect();else exiting.kill("SIGTERM");
      await waitFor("managed CLI exit",()=>!alive(exiting),25000);
    }
    assert.equal(exiting.exitCode,0,"managed CLI must drain cleanly, including a runner that exited before cleanup");
  }
  if(dbFile){
    try{
      await fs.access(dbFile);
      await waitFor("sole store owner release",()=>{
        const db=new DatabaseSync(dbFile,{readOnly:true});
        try{return db.prepare("SELECT epoch FROM store_owner WHERE id=1").get()?.epoch===null;}finally{db.close();}
      },10000);
      storeOwnerReleased=true;
    }catch(error){if(error.code!=="ENOENT")throw error;storeOwnerReleased=false;}
  }
  if(exiting&&hadStore&&wasMeasured)assert.equal(storeOwnerReleased,true,"measured Full store owner release must be observed");
  let processCheck=null;
  if(exiting&&measuredIdentities.length){
    // CIM may enumerate an exiting child whose counters/birth are already
    // unavailable. Reconcile only the same captured identities; never signal
    // a PID or treat an unreadable identity as confirmed exit.
    const started=performance.now(),pollBudgetMs=5000,pollIntervalMs=250;
    const identityCheck={variant:currentVariant,launch:currentLaunch,startedAt:new Date().toISOString(),
      pollBudgetMs,pollIntervalMs,observationLimit:24,omittedObservations:0,
      // A collector has its own timeout; this is a polling budget, not a hard
      // five-second wall-clock bound for a collection already in progress.
      identities:measuredIdentities.map(({pid,birth})=>({pid,birth})),observations:[],complete:false};
    cleanup.managedIdentityChecks.push(identityCheck);
    try{
      do{
        processCheck=await remainingProcessIdentities(identityCheck.identities);
        identityCheck.observations.push({at:new Date().toISOString(),elapsedMs:performance.now()-started,
          remaining:processCheck.remaining,unknown:processCheck.unknown});
        if(identityCheck.observations.length>identityCheck.observationLimit){
          identityCheck.observations.splice(1,1);identityCheck.omittedObservations++;
        }
        if(processCheck.remaining.length===0&&processCheck.unknown.length===0){identityCheck.complete=true;break;}
        const remainingMs=pollBudgetMs-(performance.now()-started);
        if(remainingMs<=0)break;
        await delay(Math.min(pollIntervalMs,remainingMs));
      }while(performance.now()-started<pollBudgetMs);
    }catch(error){
      identityCheck.observationError=safeCode(error.code)??safeCode(error.name)??"identity-observation-failed";throw error;
    }finally{
      identityCheck.finishedAt=new Date().toISOString();identityCheck.elapsedMs=performance.now()-started;
    }
    cleanup.remainingManagedProcesses=processCheck.remaining.length;cleanup.unknownManagedProcesses=processCheck.unknown.length;
    if(!identityCheck.complete){
      recordFailure({name:"AssertionError",code:"ERR_ASSERTION"});
      report.shutdownIdentityFailure??=identityCheck;
      report.cleanup={...cleanup,confirmed:false,teardownSucceeded:false,fixtureRetainedForFailure:true};
      // Checkpoint the initial ambiguity before either strict assertion throws.
      // A later finally retry appends evidence without replacing this record.
      try{
        if(output){await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,JSON.stringify(report,null,2)+"\n");}
        else console.error(JSON.stringify({failure:report.failure,shutdownIdentityFailure:identityCheck}));
      }catch(error){identityCheck.checkpointError=safeCode(error.code)??"identity-checkpoint-failed";}
    }
    assert.equal(processCheck.remaining.length,0,"owned managed child survived CLI shutdown");
    assert.equal(processCheck.unknown.length,0,"managed child shutdown identity could not be confirmed");
  }
  const result=exiting?{cliExitCode:exiting.exitCode,storeOwnerReleased,capturedIdentities:measuredIdentities.length,identityObservationError,remainingProcesses:processCheck?.remaining.length??null,unknownProcessIdentities:processCheck?.unknown.length??null}:null;
  if(result)cleanup.managedStops.push({variant:currentVariant,launch:currentLaunch,...result});
  if(exiting)assert.ok(!identityObservationError&&measuredIdentities.length>0,"managed shutdown identity observation incomplete");
  if(exiting){cleanup.managedRunners++;if(storeOwnerReleased)cleanup.storeOwnersReleased++;}
  runner=null;dbFile=null;measuredIdentities=[];managedRootIdentity=null;
  return result;
}
try{
  const headless=await signedFixture(candidate,"headless"),gui=guiCandidate?await signedFixture(guiCandidate,"gui"):null;
  await fs.mkdir(allowed);
  await fs.writeFile(path.join(allowed,".gitignore"),".workspace/\n");
  for(let i=0;i<64;i++)await fs.writeFile(path.join(allowed,"source-"+i+".ts"),
    (i?"import {value"+(i-1)+"} from './source-"+(i-1)+(codingWorkflow?".ts":"")+"';\n":"")+"export function value"+i+"(){ return "+(i?"value"+(i-1)+"()+1":"1")+"; }\n");
  if(codingWorkflow)await fs.writeFile(path.join(allowed,"bench.test.mjs"),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value63} from './source-63.ts';\ntest('chain propagates change',()=>assert.equal(value63(),65));\n");
  const git=(...values)=>execFileSync("git",["-C",allowed,...values],{stdio:"ignore",windowsHide:true});
  git("init","-b","main");git("add",".");git("-c","user.name=Performance fixture","-c","user.email=fixture@example.invalid","commit","-m","fixture");
  const base="http://127.0.0.1:"+await port();
  worker=spawn(process.execPath,[path.join(repo,"node_modules/wrangler/bin/wrangler.js"),"dev","--local","--ip","127.0.0.1","--port",new URL(base).port,
    "--persist-to",path.join(root,"worker"),"--var","AGENT_TOKEN:test-agent","--var","CALLER_TOKEN:test-caller","--var","ADMIN_TOKEN:test-admin",
    "--var","OPENAI_APPS_CHALLENGE:test-openai-apps-challenge"],{cwd:repo,env,stdio:"ignore",windowsHide:true});
  await waitFor("loopback Worker",async()=>(await fetch(base+"/admin/state",{headers:{authorization:"Bearer test-admin"},signal:AbortSignal.timeout(2000)})).ok);
  workerIdentities=(await processTreeSnapshot(worker.pid)).processes.map(({pid,birth})=>({pid,birth}));
  workerRootIdentity=workerIdentities.find(row=>row.pid===worker.pid)??null;
  const specs=[{kind:"lite",mode:"normal",label:"lite-before"},
    ...(codingWorkflow?[
      {kind:gui?"gui":"headless",mode:"normal",label:taskContextWorkflow?"full-discovery-serial":"full-serial",optimized:false},
      {kind:gui?"gui":"headless",mode:"normal",label:taskContextWorkflow?"full-task-focused":"full-optimized",optimized:true}
    ]:[...["normal","debug","profile"].map(mode=>({kind:"headless",mode,label:"headless-"+mode})),
      ...(gui?["normal","debug","profile"].map(mode=>({kind:"gui",mode,label:"gui-"+mode})):[])]),
    {kind:"lite",mode:"normal",label:"lite-after"}];
  if(codingWorkflow&&args.includes("--reverse-full"))[specs[1],specs[2]]=[specs[2],specs[1]];
  for(const spec of specs){
    const home=path.join(root,"home-"+spec.label);await fs.mkdir(home);
    const suffix=randomUUID().slice(0,8),agentId="perf-"+suffix;
    const creds=await provisionOperatorFixture(base,{userId:"perf-owner-"+suffix,name:"Performance fixture",agentId,agentName:"Performance fixture"});
    const config={relayUrl:base,user:creds.user,agentId,agentName:"Performance fixture",allowedRoots:allowed,terminalEnabled:true,desktopEnabled:false,credentialStorage:"file"};
    await fs.writeFile(path.join(home,"config.json"),JSON.stringify(config));
    await fs.writeFile(path.join(home,"secrets.json"),JSON.stringify({userToken:creds.userToken,agentToken:creds.agentToken}),{mode:0o600});
    await fs.writeFile(path.join(home,"fixture-release.json"),JSON.stringify({headlessVersion:headless.raw.version,sourceDirectory:headless.source,trustedKeys,
      ...(gui?{guiVersion:gui.raw.version,guiSourceDirectory:gui.source}:{})}));
    const direct=async payload=>{
      const response=await fetch(base+"/relay?agentId="+agentId,{method:"POST",headers:{authorization:"Bearer "+creds.userToken,"content-type":"application/json"},
        body:JSON.stringify({payload}),signal:AbortSignal.timeout(20000)});
      const data=await response.json();
      if(!response.ok||data.payload?.ok===false)throw Object.assign(new Error("fixture request failed"),{code:safeCode(data.payload?.error)??safeCode(data.payload?.error?.code)??("fixture_http_"+response.status)});
      return data.payload;
    };
    const mcp=async(name,args)=>{
      const response=await fetch(base+"/mcp?key="+encodeURIComponent(creds.userToken),{method:"POST",
        headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{agentId,...args}}}),signal:AbortSignal.timeout(20000)});
      const body=await response.text(),line=body.split(/\r?\n/).find(x=>x.startsWith("data: "));
      assert.ok(response.ok,"MCP HTTP request failed: "+response.status);
      const rpc=JSON.parse(line?line.slice(6):body),content=rpc.result?.content?.[0]?.text;
      assert.ok(content,"MCP content missing");
      const data=JSON.parse(content);
      if(rpc.result.isError||data.payload?.ok===false||data.ok===false)throw Object.assign(new Error("MCP fixture request failed"),{code:safeCode(data.payload?.error)??safeCode(data.payload?.error?.code)??safeCode(data.error)??"fixture_mcp_failure"});
      return data.payload;
    };
    const full=async(action,input)=>transport==="mcp"?(await mcp("full_session",{operation:action,input})).result:(await direct({action,input})).result;
    const legacy=async payload=>{
      if(transport==="relay")return direct(payload);
      const {action,...input}=payload;
      const names={"terminal.exec":"terminal_exec","fs.readMany.relative":"read_multiple_files","fs.edit":"edit_block","fs.stat":"stat_path","fs.read":"read_file"};
      assert.ok(names[action],"unmapped fixture legacy tool");
      return mcp(names[action],input);
    };
    for(const launch of (codingWorkflow?["initial-install"]:["initial-install","verified-cache"])){
      currentVariant=spec.label;currentLaunch=launch;currentStep="runner-start";lastRefresh=null;
      dbFile=spec.kind==="lite"?null:path.join(fullStateDirectory(home,config),"sessions.sqlite");
      const started=performance.now();
      runner=spawn(process.execPath,[entry,"remote",...(spec.kind==="lite"?[]:["--full"]),...(spec.kind==="headless"?["--headless"]:[]),"--plain"],
        {cwd:repo,env:{...env,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"},stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});
      await waitFor(spec.label+" readiness",async()=>{
        if(!alive(runner))throw Object.assign(new Error("fixture runner exited: "+runner.exitCode),{fatal:true});
        const result=await direct({action:"agent.config"});
        const capabilities=result?.protocol?.capabilities??[];
        return spec.kind==="lite"?!capabilities.includes("full.sessions"):capabilities.includes("full.diagnostics")&&(!spec.optimized||["full.intelligence.batch","full.jobs.wait"].every(cap=>capabilities.includes(cap)))&&(!taskContextWorkflow||["full.intelligence.task-context","full.workspace.read-batch","full.jobs.wait"].every(cap=>capabilities.includes(cap)));
      });
      const guiIdentity=spec.kind==="gui"?await waitFor("native GUI process readiness",async()=>{
        if(!alive(runner))throw Object.assign(new Error("fixture runner exited before GUI readiness"),{fatal:true});
        return observedGui(await processTreeSnapshot(runner.pid),{wait:true});
      },15000):null;
      const startupMs=performance.now()-started;
      currentStep="session-ensure";
      let taskSessionId,setupMs=0;const setupStarted=performance.now();
      if(spec.kind!=="lite"){
        const ensured=await full("full.session.ensure",{intent:"create",idempotencyKey:"benchmark",title:"Performance fixture"});
        taskSessionId=ensured.session.taskSessionId;
        currentStep="workspace-ensure";
        await full("full.workspace.ensure",{taskSessionId,kind:"git",mode:"main",repoPath:allowed});
        if(codingWorkflow){
          currentStep="intelligence-refresh";
          const indexed=await full("full.intelligence.refresh",{taskSessionId});
          lastRefresh=refreshEvidence(indexed);
          assert.equal(indexed.published,true,"fixture refresh did not publish");
        }
        currentStep="diagnostics-mode";
        await full("full.diagnostics.mode",{taskSessionId,mode:spec.mode,confirmed:true,durationMs:1800000});
      }
      setupMs=performance.now()-setupStarted;
      currentStep="tool-warmup";
      // Warm each actual route before the measured sample window.
      for(let i=0;i<5;i++)await legacy({action:"fs.stat",path:path.join(allowed,"source-0.ts")});
      currentStep="tool-samples";
      const toolMs=[],scopedMs=[],readMs=[],readPayloadBytes=[];
      for(let i=0;i<samples;i++){
        let at=performance.now();await legacy({action:"fs.stat",path:path.join(allowed,"source-0.ts")});toolMs.push(performance.now()-at);
        let common;
        if(codingWorkflow){at=performance.now();common=await legacy({action:"fs.read",path:path.join(allowed,"source-0.ts")});readMs.push(performance.now()-at);assert.ok(common.content.includes("return 1"));readPayloadBytes.push(Buffer.byteLength(JSON.stringify(common)));}
        if(taskSessionId){
          at=performance.now();const value=await full("full.workspace.read",{taskSessionId,relativePath:"source-0.ts"});scopedMs.push(performance.now()-at);if(common)assert.equal(value.content.trim(),common.content.trim());
        }
      }
      currentStep="coding-workflow";
      const workflows=[];
      const target=path.join(allowed,"source-0.ts"),original=await fs.readFile(target,"utf8");
      if(codingWorkflow)for(let trial=0;trial<trials;trial++){
        const steps=[],begin=performance.now();
        async function measured(label,call){const at=performance.now();const v=await call();steps.push({label,ms:performance.now()-at,responseBytes:Buffer.byteLength(JSON.stringify(v))});return v;}
        const mDirect=(label,payload)=>measured(label,()=>legacy(payload));
        const mFull=(action,input)=>measured(action,()=>full(action,{taskSessionId,...input}));
        try{
          if(taskSessionId&&taskContextWorkflow){
            // Start with a task identifier, not the source/consumer file paths.
            // Both Full patterns use the same durable short-job wait.
            let sourcePath,consumerPath;
            if(spec.optimized){
              const result=await mFull("full.intelligence.refresh",{taskContext:{consumerId:"instant-benchmark",query:"Fix value0",phase:"implement",requirements:["Preserve value0 consumer chain"]}});
              assert.equal(result.batchComplete,true);
              const candidate=result.taskContext.pack.items.find(r=>r.kind==="code-candidate"&&r.content.declaration?.name==="value0");
              assert.ok(candidate);
              sourcePath=candidate.content.path;
              consumerPath=candidate.content.related.find(r=>r.direction==="consumer")?.path;
              assert.equal(sourcePath,"source-0.ts");assert.equal(consumerPath,"source-1.ts");
              const reads=await mFull("full.workspace.read",{relativePaths:[sourcePath,consumerPath]});
              assert.equal(reads.batchComplete,true);assert.ok(reads.reads.every(r=>r.ok&&r.content.includes("value0")));
            }else{
              const refresh=await mFull("full.intelligence.refresh",{});assert.equal(refresh.published,true);
              const symbols=await mFull("full.intelligence.symbols",{query:"value0"});
              sourcePath=symbols.results.find(r=>r.name==="value0")?.source.path;assert.equal(sourcePath,"source-0.ts");
              const deps=await mFull("full.intelligence.dependencies",{files:[sourcePath],direction:"consumers",depth:1});
              consumerPath=deps.nodes.find(n=>n.level===1)?.file;assert.equal(consumerPath,"source-1.ts");
              for(const relativePath of [sourcePath,consumerPath]){
                const read=await mFull("full.workspace.read",{relativePath});assert.ok(read.content.includes("value0"));
              }
            }
            const edit=await mFull("full.workspace.edit",{operations:[{op:"edit",relativePath:sourcePath,edits:[{oldText:"return 1",newText:"return 2"}]}]});
            assert.equal(edit.succeeded,1);
            const tested=await mFull("full.job.start",{command:"node --test bench.test.mjs",idempotencyKey:"bench-"+trial,timeoutMs:10000,waitMs:8000});
            assert.equal(tested.settled,true);assert.equal(tested.liveOwner,false);assert.equal(tested.job.state,"exited");assert.equal(tested.job.exitCode,0);
            assert.ok(tested.chunks.some(x=>x.text.includes("chain propagates change")));
            assert.equal(steps.length,spec.optimized?4:7);
          }else if(taskSessionId&&spec.optimized){
            const context=await mFull("full.intelligence.refresh",{
              queries:[{kind:"symbols",query:"value0"},{kind:"dependencies",files:["source-0.ts"],direction:"consumers"}],
              readPaths:["source-0.ts","source-1.ts"]});
            assert.equal(context.published,true);
            assert.equal(context.queries.length,2);assert.equal(context.reads.length,2);
            assert.ok(context.queries.every(x=>x.ok));
            assert.ok(JSON.stringify(context.queries[0].result).includes("source-0.ts"));
            assert.ok(JSON.stringify(context.queries[1].result).includes("source-1.ts"));
            assert.ok(context.reads.every(x=>x.ok&&x.content.includes("value0")));
            const edit=await mFull("full.workspace.edit",{operations:[{op:"edit",relativePath:"source-0.ts",edits:[{oldText:"return 1",newText:"return 2"}]}]});
            assert.equal(edit.succeeded,1);
            const tested=await mFull("full.job.start",{command:"node --test bench.test.mjs",idempotencyKey:"bench-"+trial,timeoutMs:10000,waitMs:8000});
            assert.equal(tested.settled,true);assert.equal(tested.liveOwner,false);
            assert.equal(tested.job.state,"exited");assert.equal(tested.job.exitCode,0);
            assert.ok(tested.chunks.some(x=>x.text.includes("chain propagates change")));
            assert.equal(steps.length,3,"optimized short workflow must finish in three tool calls");
          }else if(taskSessionId){
            // Explicit reconciliation after restoring the identical fixture.
            const refreshed=await mFull("full.intelligence.refresh",{});assert.equal(refreshed.published,true);
            const symbol=await mFull("full.intelligence.symbols",{query:"value0"});assert.ok(JSON.stringify(symbol).includes("source-0.ts"));
            const dep=await mFull("full.intelligence.dependencies",{files:["source-0.ts"],direction:"consumers"});assert.ok(JSON.stringify(dep).includes("source-1.ts"));
            for(const relativePath of ["source-0.ts","source-1.ts"]){const v=await mFull("full.workspace.read",{relativePath});assert.ok(v.content.includes("value0"));}
            const edit=await mFull("full.workspace.edit",{operations:[{op:"edit",relativePath:"source-0.ts",edits:[{oldText:"return 1",newText:"return 2"}]}]});assert.equal(edit.succeeded,1);
            const job=await mFull("full.job.start",{command:"node --test bench.test.mjs",idempotencyKey:"bench-"+trial,timeoutMs:10000});
            let settled;for(let j=0;j<120;j++){settled=await mFull("full.job.status",{jobId:job.job.jobId});if(settled.job.state==="exited"&&!settled.liveOwner)break;await delay(25);}
            assert.equal(settled.job.state,"exited");assert.equal(settled.job.exitCode,0);assert.equal(settled.liveOwner,false);
            const output=await mFull("full.job.read",{jobId:job.job.jobId});assert.ok(output.chunks.some(x=>x.text.includes("chain propagates change")));
          }else{
            const found=await mDirect("git grep",{action:"terminal.exec",cwd:allowed,command:"git grep -n -e 'export function value0' -e 'source-0.ts' -- '*.ts'",timeoutMs:10000});assert.equal(found.exitCode,0);assert.ok(found.stdout.includes("source-0.ts:")&&found.stdout.includes("source-1.ts:"));
            const v=await mDirect("fs.readMany.relative",{action:"fs.readMany.relative",basePath:allowed,paths:["source-0.ts","source-1.ts"],maxTotalBytes:4096});assert.ok(v.files.every(f=>f.ok&&f.content.includes("value0")));
            await mDirect("fs.edit",{action:"fs.edit",path:target,oldText:"return 1",newText:"return 2",expectedReplacements:1});
            const tested=await mDirect("terminal.exec:test",{action:"terminal.exec",cwd:allowed,command:"node --test bench.test.mjs",timeoutMs:10000});assert.equal(tested.exitCode,0);assert.ok(tested.stdout.includes("chain propagates change"));
          }
          assert.ok((await fs.readFile(target,"utf8")).includes("return 2"));
          workflows.push({trial,temperature:trial===0?"first-command":"warm",ms:performance.now()-begin,calls:steps.length,responseBytes:steps.reduce((n,x)=>n+x.responseBytes,0),steps,passed:true});
        }finally{await fs.writeFile(target,original);}
      }
      if(codingWorkflow)console.log(JSON.stringify({variant:spec.label,setupMs,workflows:workflows.map(({trial,ms,calls,responseBytes,passed})=>({trial,ms,calls,responseBytes,passed})),read:distribution(readMs),scoped:distribution(scopedMs)}));
      currentStep="diagnostics-snapshot";
      const state=taskSessionId?await full("full.diagnostics.snapshot",{taskSessionId}):null;
      currentStep="idle-measurement";
      const beforeIdle=await processTreeSnapshot(runner.pid);
      if(guiIdentity)observedGui(beforeIdle,{expected:guiIdentity});
      await delay(idleMs);
      const afterIdle=await processTreeSnapshot(runner.pid);
      assert.ok(alive(worker),"loopback Worker must remain alive throughout the measurement");
      measuredIdentities=afterIdle.processes.map(({pid,birth})=>({pid,birth}));
      managedRootIdentity=measuredIdentities.find(row=>row.pid===runner.pid)??null;
      if(guiIdentity)observedGui(afterIdle,{expected:guiIdentity});
      const idle={source:afterIdle.source,...compareProcessSnapshots(beforeIdle,afterIdle)};
      const row={variant:spec.label,kind:spec.kind,mode:spec.mode,launch,transport,startupMs,setupMs,workflows,commonRead:{milliseconds:distribution(readMs),responseBytes:readPayloadBytes},idle,
        processSnapshots:{before:beforeIdle,after:afterIdle},refresh:lastRefresh,
        managedProcesses:afterIdle.processes.map(({pid,ppid,birth,imageName})=>({pid,parentPid:ppid,birth,...(imageName?{imageName}:{})})),
        sameLegacyTool:{action:"fs.stat",milliseconds:distribution(toolMs)},scopedFullRead:{milliseconds:distribution(scopedMs)},
        eventProcessing:state?.activity?.instrumentation??null,fixture:{sourceFiles:64,indexed:spec.kind!=="lite"},
        guiVerification:guiIdentity?{status:"same-live-GUI-at-readiness-and-both-idle-boundaries",...guiIdentity,visualCorrectness:"separate-QA"}:"not-requested"};
      rows.push(row);console.log(JSON.stringify({progress:spec.label,launch,startupMs,idleRssBytes:idle.maxObservedRssBytes,idleCpuPercent:idle.cpuPercent,toolP95Ms:row.sameLegacyTool.milliseconds.p95}));
      currentStep="shutdown";
      row.shutdown=await stopRunner();
    }
  }
  currentStep="budget-evaluation";
  const finite=values=>values.filter(value=>Number.isFinite(value));
  const budgets=[];
  for(const row of rows.filter(value=>value.kind!=="lite")){
    const baselines=rows.filter(value=>value.kind==="lite"&&value.launch===row.launch);
    const baselineMemory=finite(baselines.map(value=>value.idle.maxObservedRssBytes));
    const baselineLatency=finite(baselines.map(value=>value.sameLegacyTool.milliseconds.p95));
    const deltaMemory=row.idle.maxObservedRssBytes!==null&&baselineMemory.length
      ?{min:row.idle.maxObservedRssBytes-Math.max(...baselineMemory),max:row.idle.maxObservedRssBytes-Math.min(...baselineMemory)}:null;
    const deltaLatency=baselineLatency.length?{min:row.sameLegacyTool.milliseconds.p95-Math.max(...baselineLatency),max:row.sameLegacyTool.milliseconds.p95-Math.min(...baselineLatency)}:null;
    const check=(value,target,strict=false)=>({observed:value,target,status:value===null?"unknown":(strict?value<target:value<=target)?"met-in-this-run":"missed-in-this-run"});
    budgets.push({variant:row.variant,launch:row.launch,incrementalRssRangeBytes:deltaMemory,addedLegacyToolP95RangeMs:deltaLatency,
      incrementalIdleMemory:check(deltaMemory?.max??null,150000000),totalManagedIdleCpuPercent:check(row.idle.cpuPercent,1,true),
      addedLegacyToolP95Ms:check(deltaLatency?.max??null,5),eventProcessingP95Ms:check(row.eventProcessing?.eventProcessingP95Ms??null,1,true)});
  }
  const gitOutput=(...values)=>execFileSync("git",values,{cwd:repo,encoding:"utf8",windowsHide:true}).trim();
  report={kind:codingWorkflow?"real-loopback-coding-e2e":"real-loopback-cli-full-performance",version:codingWorkflow?2:1,createdAt:new Date().toISOString(),
    source:{head:gitOutput("rev-parse","HEAD"),dirty:gitOutput("status","--porcelain").length>0},
    environment:{node:process.version,platform:process.platform,arch:process.arch,osRelease:os.release(),logicalCpus:os.cpus().length,totalMemoryBytes:os.totalmem()},
    artifacts:{headless:{version:headless.raw.version,sha256:headless.archiveSha256},gui:gui?{version:gui.raw.version,sha256:gui.archiveSha256}:null,ephemeralTestTrust:true},
    procedure:{idleMs,samples,trials,transport,variantOrder:rows.filter(row=>row.launch==="initial-install").map(row=>row.variant),fixtureSourceFiles:codingWorkflow?65:64,workflow:taskContextWorkflow?"identifier-only discovery: Full serial refresh/symbol/dependency/two scoped reads versus one task context + multi-read; both edit and wait for real test; same 64-source chain; Lite lexical baseline":codingWorkflow?"identical 64-source chain: retrieve symbol/consumer/source, exact edit, actual node --test, assert exit/output, restore bytes between trials; serial Full polls status every25ms; optimized Full fuses retrieval and waits up to8s; Lite grep is lexical rather than semantic graph":null,memoryUnit:"decimal bytes; 150 MB = 150000000 bytes",cpuDenominator:"one logical core for the complete CLI process tree",
      startup:"Core capabilities ready; GUI variants additionally require observed named GUI process; initial-install vs verified-cache; OS page cache is not flushed; identical fixture-only CLI IPC lifecycle entry adapter",legacyToolComparison:"difference of P95s, bounded by Lite observations before and after variants"},
    rows,budgets,limitations:[
      "This is an authenticated loopback "+transport+" -> Worker -> actual CLI/Core -> installed Full host scripted workflow; it excludes production WAN and model planning/tool-selection time.",
      ...(codingWorkflow?[taskContextWorkflow?"Both Full discovery patterns use the same candidate and bounded job wait; source and consumer paths are derived from query results.":"Full serial and optimized use the same candidate; serial is the old call pattern control. The 25ms polling delay belongs to this harness, not a required Full API behavior.",
      "Lite lexical grep and Full semantic symbol/dependency queries solve this same fixture, but are not equivalent retrieval algorithms on arbitrary repositories.",
      "Startup includes an additional GUI process observation; it is not a clean Lite/Full startup comparison.",
      "Trial0 includes first command setup. Warm statistics should use trials1 onward; small samples do not establish a production SLO."]:[]),
      "Loopback Worker and OS collector are excluded from the managed CLI tree. External load is not controlled and can affect results.",
      "Idle resident memory sums may double-count shared pages; private bytes are separate and do not replace the specified resident budget.",
      "Only the bounded synthetic fixture is measured. Large repository, external build/emulator load and disk-pressure scenarios need separate evidence.",
      "Usage persistence is disabled equally in all fixture variants; default production usage I/O is outside this comparison.",
      "Zero additional per-tool Durable Object calls is checked by the separate no-quota regression, not inferred from latency.",
      "Observed budget checks are scoped measurements, not release approval or universal performance guarantees.",
      "Windows fixture teardown binds same-row CIM ancestry/creation to held process handles. Captured-identity closure is observed; transient lifetime descendants are not a kernel containment claim.",
      ...(gui?[]:["No GUI candidate was supplied; GUI process-tree budgets are unmeasured."])]};

}catch(error){
  measurementFailed=true;
  recordFailure(error);
  throw error;
}finally{
  try{await stopRunner();}catch(error){
    clean=false;console.error("Managed runner cleanup not confirmed:",error.message);
    try{
      cleanup.managedFallback=await stopFixtureTree(runner,managedRootIdentity);
      if(alive(runner))await waitFor("failed managed CLI exit",()=>!alive(runner),10000);
    }catch(failure){cleanup.managedFallback={ok:false,unknownCount:1,error:failure.message};}
    if(measuredIdentities.length)try{
      const remaining=await remainingProcessIdentities(measuredIdentities);
      cleanup.remainingManagedProcesses=remaining.remaining.length;cleanup.unknownManagedProcesses=remaining.unknown.length;
    }catch{cleanup.remainingManagedProcesses=null;cleanup.unknownManagedProcesses=null;}
  }
  if(alive(worker))try{
    const current=(await processTreeSnapshot(worker.pid)).processes.map(({pid,birth})=>({pid,birth}));
    workerIdentities=[...new Map([...workerIdentities,...current].map(row=>[row.pid+":"+row.birth,row])).values()];
  }catch{clean=false;}
  try{cleanup.workerStop=await stopFixtureTree(worker,workerRootIdentity);if(!cleanup.workerStop.ok)clean=false;}
  catch(error){clean=false;cleanup.workerStop={ok:false,unknownCount:1,error:error.message};}
  if(alive(worker))await waitFor("fixture Worker exit",()=>!alive(worker),10000).catch(()=>{clean=false;});
  cleanup.workerStopped=!!worker&&!alive(worker);
  if(workerIdentities.length)try{
    const stopped=await remainingProcessIdentities(workerIdentities);
    cleanup.remainingWorkerProcesses=stopped.remaining.length;cleanup.unknownWorkerProcesses=stopped.unknown.length;
    if(stopped.remaining.length||stopped.unknown.length)clean=false;
  }catch{clean=false;}
  if(clean&&!measurementFailed)try{await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:200});cleanup.fixtureRemoved=true;}catch{clean=false;}
  if(!clean||measurementFailed){console.error("Performance fixture retained:",root);process.exitCode=1;}
  if(report){
    report.cleanup={...cleanup,confirmed:clean,teardownSucceeded:clean,fixtureRetainedForFailure:measurementFailed&&!cleanup.fixtureRemoved};
    const evaluated=Array.isArray(report.budgets),checks=(report.budgets??[]).flatMap(row=>Object.values(row));
    report.budgetEvaluation=evaluated?"completed":"not-run";
    if(output){await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,JSON.stringify(report,null,2)+"\n");}
    else console.log(JSON.stringify(report,null,2));
    console.log(JSON.stringify({complete:clean&&!report.incomplete,variants:rows.length,budgetEvaluation:report.budgetEvaluation,budgetMisses:evaluated?checks.filter(value=>value?.status==="missed-in-this-run").length:null,budgetUnknowns:evaluated?checks.filter(value=>value?.status==="unknown").length:null,teardownSucceeded:clean,fixtureRetainedForFailure:report.cleanup.fixtureRetainedForFailure}));
  }
}
