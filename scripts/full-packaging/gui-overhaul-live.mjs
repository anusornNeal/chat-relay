import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import {spawn, execFileSync, execFile} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {randomUUID, generateKeyPairSync, sign, createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {DatabaseSync} from "node:sqlite";
import {provisionOperatorFixture} from "../../test/operator-fixture.mjs";
import {fullStateDirectory, supportedFullNode} from "../../cli/full-launch.mjs";
import {processTreeSnapshot, measureProcessTreeIdle, remainingProcessIdentities} from "./performance-processes.mjs";

// Actual installed candidate, authenticated loopback Worker, Core, Full host and jobs.
// UIAutomation observes only the child whose PID, birth and image were verified.
// No production account, runner, desktop, environment policy or debug hook is changed.
assert.equal(process.platform, "win32", "Windows UIAutomation is required");
assert.ok(supportedFullNode(), "supported Full Node baseline required");
assert.ok(process.argv[2], "Usage: node gui-overhaul-live.mjs <candidate> [--runtime-root directory] [--output report.json]");
const repo=fileURLToPath(new URL("../../", import.meta.url));
const primary=execFileSync("git", ["-C",repo,"worktree","list","--porcelain"], {encoding:"utf8",windowsHide:true})
  .split(/\r?\n/).find(line=>line.startsWith("worktree ")).slice(9);
const args=process.argv.slice(3), option=name=>{const index=args.indexOf(name);return index<0?null:args[index+1];};
const candidate=path.resolve(process.argv[2]);
const runtimeBase=path.resolve(option("--runtime-root")??path.join(primary,".workspace","builds"));
const output=path.resolve(option("--output")??path.join(primary,".workspace","qa-REL-61","live-gui-report.json"));
const relative=path.relative(path.join(primary,".workspace"),runtimeBase);
assert.ok(relative===""||(!relative.startsWith("..")&&!path.isAbsolute(relative)), "fixture runtime must stay in this project's .workspace");
await fs.mkdir(runtimeBase,{recursive:true});
const root=await fs.mkdtemp(path.join(runtimeBase,"go-"));
const home=path.join(root,"home"), allowed=path.join(root,"repository"), source=path.join(root,"source");
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const execute=promisify(execFile);
const alive=child=>child&&child.exitCode===null&&child.signalCode===null;
const ps=value=>"'"+value.replaceAll("'","''")+"'";
const runId=randomUUID(), title="GUI live P0";
const busyChanges="Workspace is busy. Refresh Changes after the running operation finishes.";
const report={kind:"actual-installed-tauri-gui-loopback",version:1,runId,startedAt:new Date().toISOString(),status:"starting",
  checks:{},observations:[],requests:{mcp:{},direct:{}},measurements:{},
  limitations:["An installed candidate with ephemeral local test trust is measured, not the user's production account.",
    "UIAutomation proves accessible text and actions; screenshots and subjective design fidelity are separate checks.",
    "RSS sums can double-count shared pages. CPU is unknown if the measured process set changes.",
    "WebView2 may retain browser subprocesses after window disposal; resource observations follow a five-second settle.",
    "Core excludes overlapping Full and legacy terminal effects, so their continuity is tested in separate workload phases.",
    "The observer and loopback Worker are outside the measured CLI tree."]};
let worker,runner,reopenRequest,base,creds,config,stateDirectory,guiBinary,core,host,gui,taskSessionId,workspaceRoot,jobId,legacyId,ownerEpoch;
let step="prepare",rpcId=0,stopping=false,legacyRequested=false;
const secrets=[],known=new Map(),runnerLogs=[];
for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>{stopping=true;});
function remember(tree){for(const row of tree.processes)known.set(row.pid+":"+row.birth,{pid:row.pid,birth:row.birth});}
async function save(){await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,JSON.stringify(report,null,2)+"\n");}
function redacted(value,limit=6000){
  let text=String(value??"");
  for(const secret of secrets)if(secret)text=text.split(secret).join("[redacted]");
  return text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi,"Bearer [redacted]").slice(-limit).toWellFormed();
}
function safeError(error){return {step,message:redacted(error?.message??error)};}
function runnerLogSnapshot(){
  return runnerLogs.map(row=>({step:row.step,pid:row.pid,closedAt:row.closedAt,exitCode:row.exitCode,signal:row.signal,
    streams:Object.fromEntries(["stdout","stderr"].map(stream=>{
      const end=row[stream].lastIndexOf("\n")+1,complete=row[stream].slice(0,end);
      return [stream,{text:redacted(complete,8192),capturedChars:complete.length,
        captureDroppedChars:row.dropped[stream],trailingPartialChars:row[stream].length-end}];
    }))}));
}
const statSummary=value=>({bytes:value.size,createdAt:value.birthtime.toISOString(),modifiedAt:value.mtime.toISOString()});
async function crashpadDiagnostics(){
  if(!stateDirectory)return {unavailable:"No fixture state directory"};
  const directory=path.join(stateDirectory,"webview","EBWebView","Crashpad"),result={directory,reports:[]};
  try{
    const file=path.join(directory,"watson_metadata"),stat=await fs.stat(file),handle=await fs.open(file,"r");
    const buffer=Buffer.alloc(8192);let bytesRead;
    try{({bytesRead}=await handle.read(buffer,0,buffer.length,0));}finally{await handle.close();}
    const raw=buffer.subarray(0,bytesRead).toString("latin1"),fields={};
    // Read only bounded, allowlisted ASCII fields, never crash-dump memory.
    for(const name of ["ApplicationName","ApplicationVersion","ModuleName","ModuleVersion","ModuleOffset","ProcessType","SubCode","process_id"]){
      const match=raw.match(new RegExp("\\b"+name+"=([^;\\x00]{1,256})"));
      if(match)fields[name]=redacted(match[1],256);
    }
    result.metadata={...statSummary(stat),readTruncated:stat.size>bytesRead,fields};
  }catch(error){result.metadataError=safeError(error);}
  try{
    const directoryEntries=await fs.opendir(path.join(directory,"reports"));
    for await(const entry of directoryEntries){
      if(!entry.isFile()||!entry.name.toLowerCase().endsWith(".dmp"))continue;
      if(result.reports.length===8){result.reportsTruncated=true;break;}
      result.reports.push({name:entry.name,...statSummary(await fs.stat(path.join(directory,"reports",entry.name)))});
    }
  }catch(error){result.reportsError=safeError(error);}
  return result;
}
async function failureDiagnostics(){
  const result={startedAt:new Date().toISOString(),step,limits:{
    cliRecords:8,streamViewUtf16Chars:8192,streamCaptureUtf16Chars:16384,
    processRows:64,crashMetadataBytes:8192,crashReportStats:8,dumpContentsRead:false,
    observation:"Failure-only diagnostics before teardown; not a performance acceptance sample",
  }};
  const work=[
    ["nativeWindow",async()=>gui&&guiBinary?windows():{unavailable:"No observed GUI identity"}],
    ["ownedProcessTree",async()=>{
      if(!alive(runner))return {unavailable:"Fixture runner already exited"};
      const tree=await processTreeSnapshot(runner.pid);remember(tree);
      return {...tree,processes:tree.processes.slice(0,64),rowsTruncated:tree.processes.length>64};
    }],
    ["browserCrash",crashpadDiagnostics],
  ];
  const outcomes=await Promise.allSettled(work.map(([,read])=>read()));
  outcomes.forEach((outcome,index)=>{result[work[index][0]]=outcome.status==="fulfilled"?outcome.value:{error:safeError(outcome.reason)};});
  result.runnerOutput=runnerLogSnapshot();result.finishedAt=new Date().toISOString();return result;
}
async function waitFor(label,work,ms=30000){
  const until=performance.now()+ms;let last;
  while(performance.now()<until){
    if(stopping)throw Error("fixture_stopped");
    try{const value=await work();if(value)return value;}catch(error){last=error;if(error.fatal)throw error;}
    await pause(250);
  }
  throw Error(label+" timed out"+(last?": "+String(last.message).slice(0,1000):""));
}
function stopTree(child){
  if(!alive(child))return;
  try{execFileSync("taskkill.exe",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});}catch{}
}
async function port(){
  const server=net.createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
const environmentNames=new Set(["path","pathext","comspec","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all","number_of_processors","processor_architecture"]);
const childEnvironment=Object.fromEntries(Object.entries(process.env).filter(([name])=>environmentNames.has(name.toLowerCase())));
const adminToken="fixture-admin-"+randomUUID();secrets.push(adminToken);
Object.assign(childEnvironment,{WRANGLER_SEND_METRICS:"false",CI:"1",TEST_ADMIN_TOKEN:adminToken});
async function direct(payload){
  report.requests.direct[payload.action]=(report.requests.direct[payload.action]??0)+1;
  const response=await fetch(base+"/relay?agentId="+config.agentId,{method:"POST",
    headers:{authorization:"Bearer "+creds.userToken,"content-type":"application/json"},body:JSON.stringify({payload}),signal:AbortSignal.timeout(22000)});
  const data=await response.json();
  assert.ok(response.ok&&data.payload?.ok!==false,"direct "+payload.action+" failed: "+String(data.payload?.error??response.status));
  return data.payload;
}
async function full(operation,input){
  report.requests.mcp[operation]=(report.requests.mcp[operation]??0)+1;
  const response=await fetch(base+"/mcp?key="+encodeURIComponent(creds.userToken),{method:"POST",
    headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
    body:JSON.stringify({jsonrpc:"2.0",id:++rpcId,method:"tools/call",params:{name:"full_session",arguments:{agentId:config.agentId,operation,input}}}),
    signal:AbortSignal.timeout(24000)});
  const body=await response.text(),line=body.split(/\r?\n/).find(value=>value.startsWith("data: "));
  const rpc=JSON.parse(line?line.slice(6):body);
  assert.ok(response.ok&&rpc.result?.content?.[0]?.text,"MCP "+operation+" response");
  const data=JSON.parse(rpc.result.content[0].text);
  assert.ok(rpc.result.isError!==true&&data.payload?.ok===true,"MCP "+operation+" failed: "+String(data.payload?.error??"unavailable"));
  return data.payload.result;
}
async function ready(){
  if(!alive(runner))throw Object.assign(Error("owned CLI exited"),{fatal:true});
  const current=await direct({action:"agent.config"});
  return ["full.sessions","full.workspace.isolated","full.jobs","full.verification"].every(cap=>current.protocol?.capabilities?.includes(cap))?current:null;
}
function cli(){
  const child=spawn(process.execPath,[path.join(repo,"scripts","full-packaging","fixture-remote.mjs"),"remote","--full","--plain"],{
    cwd:repo,env:{...childEnvironment,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"},
    stdio:["ignore","pipe","pipe","ipc"],windowsHide:true});
  const row={step,pid:child.pid,stdout:"",stderr:"",dropped:{stdout:0,stderr:0},droppingLine:{stdout:false,stderr:false}};
  runnerLogs.push(row);if(runnerLogs.length>8)runnerLogs.shift();
  const append=(stream,chunk)=>{
    let data=String(chunk);
    if(row.droppingLine[stream]){
      const end=data.indexOf("\n");
      if(end<0){row.dropped[stream]+=data.length;return;}
      row.dropped[stream]+=end+1;data=data.slice(end+1);row.droppingLine[stream]=false;
    }
    const combined=row[stream]+data;
    if(combined.length<=16384){row[stream]=combined;return;}
    // Drop a whole leading line so a clipped credential fragment cannot be
    // persisted. Incomplete trailing lines are omitted by runnerLogSnapshot.
    const end=combined.indexOf("\n",combined.length-16384);
    row[stream]=end<0?"":combined.slice(end+1);row.droppingLine[stream]=end<0;
    row.dropped[stream]+=combined.length-row[stream].length;
  };
  const stdout=chunk=>append("stdout",chunk),stderr=chunk=>append("stderr",chunk);
  child.stdout.setEncoding("utf8");child.stderr.setEncoding("utf8");
  child.stdout.on("data",stdout);child.stderr.on("data",stderr);
  child.once("close",(code,signal)=>{
    row.closedAt=new Date().toISOString();row.exitCode=code;row.signal=signal;
    child.stdout.off("data",stdout);child.stderr.off("data",stderr);
  });
  return child;
}
async function identities(){
  const current=await ready(),tree=await processTreeSnapshot(runner.pid);remember(tree);
  assert.equal(current.connection.processId,core.pid,"Core PID must remain unchanged");
  for(const original of [core,host,gui]){
    assert.ok(tree.processes.some(row=>row.pid===original.pid&&row.birth===original.birth),"owned process birth identity changed");
  }
  assert.equal(current.connection.reconnectCount,core.connection.reconnectCount);
  assert.equal(current.connection.serverConnectionGeneration,core.connection.serverConnectionGeneration);
  assert.equal(tree.processes.filter(row=>row.ppid===core.pid&&row.imageName?.toLowerCase()==="chat-relay-full-desktop.exe").length,1);
  return tree;
}
async function windows(operation="inspect"){
  const {stdout}=await execute("powershell.exe",["-NoProfile","-NonInteractive","-File",path.join(repo,"scripts/full-packaging/webview-window.ps1"),
    "-GuiProcessId",String(gui.pid),"-Binary",guiBinary,"-Operation",operation],{encoding:"utf8",windowsHide:true,timeout:15000,maxBuffer:128*1024});
  return JSON.parse(stdout.trim().replace(/^\uFEFF/,""));
}
async function ui(actions=[],includes=[],absent=[]){
  const plan=path.join(root,"uia-"+randomUUID()+".json");
  await fs.writeFile(plan,JSON.stringify({pid:gui.pid,birth:gui.birth,binary:guiBinary,actions,includes,absent}));
  try{
    const {stdout}=await execute("powershell.exe",["-NoProfile","-NonInteractive","-File",path.join(repo,"scripts/full-packaging/webview-accessibility.ps1"),"-PlanPath",plan],
      {encoding:"utf8",windowsHide:true,timeout:25000,maxBuffer:512*1024});
    const value=JSON.parse(stdout.trim().replace(/^\uFEFF/,""));assert.equal(value.ok,true);
    report.observations.push({step,...value});await save();return value;
  }catch(error){
    let failed;
    try{failed=JSON.parse(String(error.stdout??"").trim().replace(/^\uFEFF/,""));}catch{}
    if(failed?.ok===false&&failed.pid===gui.pid){
      report.observations.push({step,...failed});await save();
      throw Error("UI observation failed; missing: "+JSON.stringify(failed.missing??[])+"; unexpected: "+JSON.stringify(failed.unexpected??[]));
    }
    throw error;
  }finally{await fs.rm(plan,{force:true});}
}
const invoke=(name,role="Button")=>({type:"invoke",name,role});
async function jobState(){const value=await full("full.job.status",{taskSessionId,jobId});return value;}
async function legacyState(){return direct({action:"terminal.read.compact",sessionId:legacyId,afterSeq:0,maxChars:1200,outputMode:"tail",outputChars:1200,waitMs:0});}
async function runningFull(){
  const fullJob=await jobState();
  assert.equal(fullJob.job.state,"running");assert.equal(fullJob.liveOwner,true);
  return {fullJobId:fullJob.job.jobId,fullState:fullJob.job.state};
}
async function runningLegacy(){
  const legacy=await legacyState();
  assert.equal(legacy.status,"running");
  return {legacySessionId:legacy.sessionId,legacyState:legacy.status};
}
async function completedOnce(directory,kind){
  assert.equal(await fs.readFile(path.join(directory,"qa-complete-"+kind+".txt"),"utf8"),"completed");
  assert.equal(await fs.readFile(path.join(directory,"qa-launches-"+kind+".txt"),"utf8"),"started\n","job must not replay on reopen");
}
async function reopen(){
  reopenRequest=cli();
  await waitFor("same-owner CLI reopen",()=>!alive(reopenRequest),15000);assert.equal(reopenRequest.exitCode,0);
  await waitFor("recreated visible WebView",async()=>{const current=await windows();return current.windows.some(window=>window.title==="Chat Relay");},15000);
  await identities();
}
async function waitOwnerReleased(){
  await waitFor("sole store owner release",async()=>{
    let db;try{db=new DatabaseSync(path.join(stateDirectory,"sessions.sqlite"),{readOnly:true});return db.prepare("SELECT epoch FROM store_owner WHERE id=1").get()?.epoch===null;}
    finally{db?.close();}
  },10000);
}
try{
  await Promise.all([home,allowed,source].map(directory=>fs.mkdir(directory,{recursive:true})));
  const manifest=JSON.parse(await fs.readFile(path.join(candidate,"manifest.unsigned.json"),"utf8"));
  assert.equal(manifest.metadata.mode,"gui");assert.equal(manifest.platform,"win32");assert.equal(manifest.arch,process.arch);
  const archive=await fs.readFile(path.join(candidate,"artifact.tar"));
  report.candidate={version:manifest.version,sha256:createHash("sha256").update(archive).digest("hex"),ephemeralTestTrust:true,metadata:manifest.metadata};
  const {privateKey,publicKey}=generateKeyPairSync("ed25519"),payload=Buffer.from(JSON.stringify(manifest));
  await fs.writeFile(path.join(source,"manifest.json"),JSON.stringify({keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,privateKey).toString("base64")}));
  await fs.writeFile(path.join(source,"artifact.tar"),archive);
  await fs.writeFile(path.join(home,"fixture-release.json"),JSON.stringify({guiVersion:manifest.version,guiSourceDirectory:source,trustedKeys:{fixture:publicKey.export({type:"spki",format:"pem"})}}));
  await fs.writeFile(path.join(allowed,".gitignore"),".workspace/\nqa-*\n");
  await fs.writeFile(path.join(allowed,"fixture.txt"),"before-rel61\n");
  await fs.writeFile(path.join(allowed,"fixture-job.mjs"),[
    "import fs from 'node:fs/promises';",
    "const kind=process.argv[2]; if(!['full','legacy','quit'].includes(kind))process.exit(90);",
    "await fs.appendFile('qa-launches-'+kind+'.txt','started\\n');",
    "await fs.writeFile('qa-started-'+kind+'.txt','started'); console.log('REL61 live job '+kind); console.log('access_token=fixture-display-marker');",
    "const until=Date.now()+300000;let released=false;",
    "while(Date.now()<until){try{await fs.access('qa-release-'+kind+'.txt');released=true;break;}catch{} await new Promise(r=>setTimeout(r,250));}",
    "if(!released)process.exit(91);await fs.writeFile('qa-complete-'+kind+'.txt','completed');console.log('REL61 job completed '+kind);"
  ].join("\n")+"\n");
  const git=(...values)=>execFileSync("git",["-C",allowed,...values],{stdio:"ignore",windowsHide:true});
  git("init","-b","main");git("config","core.autocrlf","false");git("add",".");
  git("-c","user.name=GUI fixture","-c","user.email=fixture@example.invalid","commit","-m","GUI fixture");
  base="http://127.0.0.1:"+await port();
  const tokens={agent:"fixture-agent-"+randomUUID(),caller:"fixture-caller-"+randomUUID()};secrets.push(tokens.agent,tokens.caller);
  worker=spawn(process.execPath,[path.join(repo,"node_modules","wrangler","bin","wrangler.js"),"dev","--local","--ip","127.0.0.1","--port",new URL(base).port,
    "--persist-to",path.join(root,"worker"),"--var","AGENT_TOKEN:"+tokens.agent,"--var","CALLER_TOKEN:"+tokens.caller,"--var","ADMIN_TOKEN:"+adminToken,
    "--var","OPENAI_APPS_CHALLENGE:fixture-challenge"],{cwd:repo,env:childEnvironment,stdio:"ignore",windowsHide:true});
  step="loopback-worker";
  await waitFor("loopback Worker",async()=>(await fetch(base+"/admin/state",{headers:{authorization:"Bearer "+adminToken},signal:AbortSignal.timeout(2000)})).ok,45000);
  const previousAdmin=process.env.TEST_ADMIN_TOKEN;process.env.TEST_ADMIN_TOKEN=adminToken;
  try{creds=await provisionOperatorFixture(base,{userId:"overhaul-owner-"+runId.slice(0,8),name:"GUI fixture",agentId:"overhaul-"+runId.slice(0,8),agentName:"GUI overhaul fixture"});}
  finally{if(previousAdmin===undefined)delete process.env.TEST_ADMIN_TOKEN;else process.env.TEST_ADMIN_TOKEN=previousAdmin;}
  secrets.push(creds.userToken,creds.agentToken);
  config={relayUrl:base,user:creds.user,agentId:creds.agent.id,agentName:"GUI overhaul fixture",allowedRoots:allowed,terminalEnabled:true,desktopEnabled:false,credentialStorage:"file"};
  await fs.writeFile(path.join(home,"config.json"),JSON.stringify(config));
  await fs.writeFile(path.join(home,"secrets.json"),JSON.stringify({userToken:creds.userToken,agentToken:creds.agentToken}),{mode:0o600});
  stateDirectory=fullStateDirectory(home,config);
  step="installed-gui";runner=cli();
  const initial=await waitFor("verified installed GUI",ready,60000),tree=await processTreeSnapshot(runner.pid);remember(tree);
  const coreRow=tree.processes.find(row=>row.pid===initial.connection.processId);
  assert.ok(coreRow?.birth);core={...coreRow,connection:initial.connection};
  const children=tree.processes.filter(row=>row.ppid===core.pid);
  const hosts=children.filter(row=>row.imageName?.toLowerCase()==="node.exe");
  const guis=children.filter(row=>row.imageName?.toLowerCase()==="chat-relay-full-desktop.exe");
  assert.equal(hosts.length,1);assert.equal(guis.length,1);host=hosts[0];gui=guis[0];
  const installed=(await fs.readdir(path.join(home,"full-cache"),{recursive:true})).filter(name=>name.replaceAll("\\","/").endsWith("/gui/chat-relay-full-desktop.exe"));
  assert.equal(installed.length,1);guiBinary=path.join(home,"full-cache",installed[0]);
  report.processes={runnerPid:runner.pid,core:{pid:core.pid,birth:core.birth},host,gui};
  await waitFor("visible installed monitor",async()=>(await windows()).windows.some(window=>window.title==="Chat Relay"),15000);
  step="create-task";
  const created=await full("full.session.ensure",{intent:"create",title,projectKey:"gui-overhaul-live",idempotencyKey:"overhaul-live"});
  taskSessionId=created.session.taskSessionId;
  await full("full.workspace.ensure",{taskSessionId,kind:"git",mode:"isolated",repoPath:allowed});
  const snapshot=await full("full.session.snapshot",{taskSessionId});ownerEpoch=snapshot.cursor.producerEpoch;
  assert.equal(snapshot.workspace.state,"ready");assert.equal(snapshot.workspace.mode,"isolated");
  workspaceRoot=path.join(allowed,".workspace","worktrees","full-"+snapshot.workspace.workspaceId);
  assert.equal(await fs.readFile(path.join(workspaceRoot,"fixture.txt"),"utf8"),"before-rel61\n");
  report.session={taskSessionId,workspaceId:snapshot.workspace.workspaceId,ownerEpoch};
  await ui([invoke("Refresh")],[title]);
  await ui([invoke(title)],[title,"Activity","Changes"]);
  report.checks.sessionSelectedThroughUi=true;
  step="live-diff";
  await fs.writeFile(path.join(workspaceRoot,"fixture.txt"),"after-rel61\n");
  await ui([invoke("Changes","TabItem")],["fixture.txt"]);
  // The only changed file expands automatically; clicking it again would collapse it.
  await ui([],["before-rel61","after-rel61"]);
  report.checks.liveOwnedGitDiffVisible=true;
  step="start-real-work";
  const command="& "+ps(process.execPath)+" fixture-job.mjs full; exit $LASTEXITCODE";
  await full("full.intelligence.refresh",{taskSessionId});
  const beforePlan=await full("full.session.snapshot",{taskSessionId});
  const planned=await full("full.verification.plan",{taskSessionId,expectedRevision:beforePlan.session.revision,
    requirements:[{requirementId:"gui-continuity",title:"Owned work completes after WebView destruction and recreation"}],
    checks:[{checkId:"gui-live-continuity",title:"Owned fixture job",requirementIds:["gui-continuity"],mandatory:true,command,timeoutMs:330000,paths:["fixture-job.mjs"]}],
    risk:"normal",knownImplementationComplete:true,staticReviewComplete:true});
  assert.equal(planned.eligibleForExecution,true);
  const launched=await full("full.job.start",{taskSessionId,idempotencyKey:"overhaul-full",command,timeoutMs:330000,verificationCheckId:"gui-live-continuity"});
  jobId=launched.job.jobId;
  await waitFor("real Full job running",runningFull,15000);
  await identities();
  report.jobs={fullJobId:jobId};
  report.measurements.workload="one running owned Full job";
  step="real-output";
  await ui([invoke("Output","TabItem")],["REL61 live job full","[redacted]"],["fixture-display-marker"]);
  report.checks.realOwnedOutputRedacted=true;
  await ui([invoke("Changes","TabItem")],[busyChanges],["before-rel61","after-rel61"]);
  report.checks.changesShowsBusyDuringFullJob=true;
  step="visible-measurement";
  await identities();await runningFull();
  report.measurements.visible=await measureProcessTreeIdle(runner.pid,5000);
  for(let cycle=1;cycle<=2;cycle++){
    step="close-cycle-"+cycle;
    const current=await identities();const rendererIds=current.processes.filter(row=>row.imageName?.toLowerCase()==="msedgewebview2.exe").map(row=>({pid:row.pid,birth:row.birth}));
    assert.ok(rendererIds.length>0,"the observed visible candidate must have real WebView2 children");
    await windows("close");
    await waitFor("owned WebView window destroyed",async()=>(await windows()).windows.length===0,12000);
    const active=await runningFull();await identities();
    const currentSession=await full("full.session.snapshot",{taskSessionId});assert.equal(currentSession.cursor.producerEpoch,ownerEpoch);
    // Closing a WebView does not promise immediate termination of every shared
    // WebView2 broker. Observe surviving identities after a bounded settle, and
    // assess actual window disposal plus same-workload tree residency separately.
    await pause(5000);
    const webviewChildrenAfterSettle=await remainingProcessIdentities(rendererIds);
    assert.equal((await windows()).windows.length,0);
    await runningFull();
    report.checks["fullJobSurvivedClose"+cycle]=true;
    report.checks["ownedWindowDisposed"+cycle]=true;
    report.observations.push({step,active,settleMs:5000,webviewChildrenAfterSettle});
    if(cycle===1){
      step="tray-measurement";report.measurements.tray=await measureProcessTreeIdle(runner.pid,5000);
      for(const [metric,reduction] of [["maxObservedRssBytes","rssReductionBytes"],["maxObservedPrivateBytes","privateReductionBytes"],["maxObservedPrivateWorkingSetBytes","privateWorkingSetReductionBytes"]]){
        const visible=report.measurements.visible[metric],tray=report.measurements.tray[metric];
        report.measurements[reduction]=Number.isFinite(visible)&&Number.isFinite(tray)?visible-tray:null;
      }
      assert.ok(report.measurements.rssReductionBytes>0&&report.measurements.privateReductionBytes>0,
        "settled tray RSS and private commit must be below the visible tree under the same running Full job");
      await runningFull();
      report.checks.trayReducesMeasuredResidency=true;
    }
    step="reopen-cycle-"+cycle;await reopen();await runningFull();
    await ui([],[title,busyChanges],["before-rel61","after-rel61"]);
    report.checks["selectionAndChangesRestored"+cycle]=true;
    report.checks["coreHostAndGuiIdentityPreserved"+cycle]=true;
  }
  step="complete-full-work";
  await fs.writeFile(path.join(workspaceRoot,"qa-release-full.txt"),"release");
  const completed=await waitFor("Full job completion",async()=>{const state=await jobState();return state.job.state==="exited"&&!state.liveOwner?state:null;},30000);
  assert.equal(completed.job.exitCode,0);await completedOnce(workspaceRoot,"full");
  await ui([invoke("Refresh")],["before-rel61","after-rel61"],[busyChanges]);
  report.checks.changesRecoversAfterFullJob=true;
  const finalSession=await full("full.session.snapshot",{taskSessionId});
  const evidence=await full("full.verification.record",{taskSessionId,jobId,expectedRevision:finalSession.session.revision});
  assert.equal(evidence.evidence.outcome,"pass");report.evidence={evidenceId:evidence.evidence.evidenceId,outcome:evidence.evidence.outcome};
  report.checks.realJobEvidenceRecorded=true;
  // Core deliberately excludes overlapping owned and legacy effects. Exercise
  // the independent terminal only after the Full job has released its lease.
  step="start-legacy-work";legacyRequested=true;
  const legacy=await direct({action:"terminal.start",cwd:allowed,command:"& "+ps(process.execPath)+" fixture-job.mjs legacy; exit $LASTEXITCODE"});
  legacyId=legacy.sessionId;report.jobs.legacySessionId=legacyId;
  await waitFor("real legacy terminal running",runningLegacy,15000);
  await identities();
  step="close-legacy-cycle";
  await windows("close");
  await waitFor("owned window destroyed during legacy work",async()=>(await windows()).windows.length===0,12000);
  const legacyActive=await runningLegacy();await identities();
  report.checks.legacyTerminalSurvivedClose=true;
  report.observations.push({step,active:legacyActive});
  step="reopen-legacy-cycle";
  await reopen();await runningLegacy();
  await ui([],["before-rel61","after-rel61"]);
  assert.equal((await full("full.session.snapshot",{taskSessionId})).cursor.producerEpoch,ownerEpoch);
  report.checks.legacyIdentityAndSelectionPreserved=true;
  step="complete-legacy-work";
  await fs.writeFile(path.join(allowed,"qa-release-legacy.txt"),"release");
  const legacyCompleted=await waitFor("legacy terminal completion",async()=>{const state=await legacyState();return state.status==="exited"?state:null;},30000);
  assert.equal(legacyCompleted.exitCode,0);await completedOnce(allowed,"legacy");
  report.checks.bothJobsCompletedExactlyOnce=true;
  step="confirmed-quit";
  // Keep one new real Full job active to observe complete graceful process teardown.
  const quitJob=await full("full.job.start",{taskSessionId,idempotencyKey:"overhaul-quit",command:"& "+ps(process.execPath)+" fixture-job.mjs quit; exit $LASTEXITCODE",timeoutMs:330000});
  report.jobs.quitJobId=quitJob.job.jobId;
  await waitFor("owned Quit fixture job running",async()=>{const value=await full("full.job.status",{taskSessionId,jobId:quitJob.job.jobId});return value.job.state==="running"&&value.liveOwner;},15000);
  await identities();
  await ui([invoke("Agent menu")],["Quit agent"]);
  await ui([invoke("Quit agent")],["Quit Chat Relay?","Cancel"]);
  await ui([invoke("Cancel")],[title]);
  assert.ok(alive(runner));await identities();report.checks.cancelQuitPreservesRunner=true;
  await ui([invoke("Agent menu")],["Quit agent"]);
  await ui([invoke("Quit agent")],["Quit Chat Relay?"]);
  // The accepted action tears this window down, so do not request another snapshot.
  const quitPlan=path.join(root,"uia-quit.json");
  await fs.writeFile(quitPlan,JSON.stringify({pid:gui.pid,birth:gui.birth,binary:guiBinary,actions:[invoke("Quit agent")],allowWindowClosed:true}));
  try{await execute("powershell.exe",["-NoProfile","-NonInteractive","-File",path.join(repo,"scripts/full-packaging/webview-accessibility.ps1"),"-PlanPath",quitPlan],{encoding:"utf8",windowsHide:true,timeout:30000,maxBuffer:128*1024});}
  catch(error){report.quitDeliveryError=safeError(error);}
  await waitFor("confirmed GUI Quit completes graceful runner exit",()=>!alive(runner),25000);
  assert.equal(runner.exitCode,0);await waitOwnerReleased();
  const remaining=await waitFor("all known owned processes exit",async()=>{const state=await remainingProcessIdentities([...known.values()]);return state.remaining.length===0&&state.unknown.length===0?state:null;},15000);
  report.checks.confirmedQuitStopsCoreHostGuiAndJobs=true;report.checks.storeOwnerReleased=true;report.teardownIdentities=remaining;
  report.status="passed";
}catch(error){
  report.status=stopping?"aborted":"failed";report.error=safeError(error);process.exitCode=1;
  try{report.failureDiagnostics=await failureDiagnostics();}catch(diagnosticError){report.failureDiagnosticsError=safeError(diagnosticError);}
  await save();
}finally{
  step="cleanup";
  let clean=true;
  if(legacyRequested&&!report.checks.bothJobsCompletedExactlyOnce){
    const release=report.fixtureLegacyCleanup={requested:false,completionObserved:false,launchAcknowledged:Boolean(legacyId),timeoutMs:5000};
    try{
      // Stop only the private fixture we authored; never signal an old PID.
      // The request can execute even if its RPC response never arrives.
      // Do this while its shell/root is still owned, before disconnecting CLI.
      await fs.writeFile(path.join(allowed,"qa-release-legacy.txt"),"release");release.requested=true;
      const until=performance.now()+release.timeoutMs;
      while(performance.now()<until){
        try{release.completionObserved=await fs.readFile(path.join(allowed,"qa-complete-legacy.txt"),"utf8")==="completed";}
        catch(error){if(error.code!=="ENOENT")throw error;}
        if(release.completionObserved)break;
        await pause(100);
      }
      if(!release.completionObserved)clean=false;
    }catch(error){clean=false;release.error=safeError(error);}
    release.finishedAt=new Date().toISOString();
  }
  if(alive(runner)){
    if(runner.connected)runner.disconnect();else runner.kill("SIGTERM");
    const until=performance.now()+25000;while(alive(runner)&&performance.now()<until)await pause(100);
    if(alive(runner)){clean=false;stopTree(runner);}
  }
  stopTree(reopenRequest);stopTree(worker);
  const until=performance.now()+10000;while((alive(worker)||alive(runner)||alive(reopenRequest))&&performance.now()<until)await pause(100);
  clean=clean&&!alive(worker)&&!alive(runner)&&!alive(reopenRequest);
  if(known.size){
    try{
      const identityDeadline=performance.now()+10000;
      let remaining;
      do{
        remaining=await remainingProcessIdentities([...known.values()]);
        if(remaining.remaining.length===0&&remaining.unknown.length===0)break;
        await pause(250);
      }while(performance.now()<identityDeadline);
      report.cleanupIdentities=remaining;
      clean=clean&&remaining.remaining.length===0&&remaining.unknown.length===0;
    }catch(error){clean=false;report.cleanupIdentityError=safeError(error);}
  }
  await fs.rm(path.join(home,"secrets.json"),{force:true}).catch(()=>{clean=false;});
  report.finishedAt=new Date().toISOString();report.checks.managedProcessesStopped=clean;
  await save();
  report.checks.ephemeralFixtureRemoved=false;
  // Preserve original crash/profile evidence on failure even when processes
  // stopped cleanly. Artifact retention is separate from process cleanup.
  if(clean&&report.status==="passed"){try{await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:250});report.checks.ephemeralFixtureRemoved=true;}catch(error){clean=false;report.cleanupError=safeError(error);}}
  if(!clean){report.status="failed";process.exitCode=1;}
  if(!report.checks.ephemeralFixtureRemoved)report.retainedFixtureDirectory=root;
  report.checks.cleanFixtureTeardown=clean;await save();
  console.log(JSON.stringify({status:report.status,reportFile:output,checks:report.checks}));
}
