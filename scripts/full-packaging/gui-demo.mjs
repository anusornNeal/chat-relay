import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {watch} from "node:fs";
import path from "node:path";
import net from "node:net";
import {spawn,execFileSync,execFile} from "node:child_process";
import {once} from "node:events";
import {randomUUID,generateKeyPairSync,sign,createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {DatabaseSync} from "node:sqlite";
import {provisionOperatorFixture} from "../../test/operator-fixture.mjs";
import {fullStateDirectory,supportedFullNode} from "../../cli/full-launch.mjs";
import {processTreeSnapshot} from "../../scripts/full-packaging/performance-processes.mjs";

// Reusable local GUI demo and QA harness. It never targets an existing Worker,
// account, runner or desktop. All GUI actions remain real presentation calls.
// Usage: node scripts/full-packaging/gui-demo.mjs <gui-candidate> [--runtime-root <short-directory>]
// Control: node scripts/full-packaging/gui-demo.mjs --control <emitted-command-directory> <action> [comma-separated-observations]
// The optional control mode submits one bounded command and waits for its result.
if(process.argv[2]==="--control"){
  const directory=path.resolve(process.argv[3]??""),action=process.argv[4];
  const actions=["inspect","start-cancel-job","verify-cancelled","start-continuity-job","verify-window-closed","reopen-gui","await-complete",
    "start-legacy-job","verify-legacy-window-closed","reopen-legacy-gui","complete-legacy-job","restart-runtime","verify-artifact-gui","seed-navigation","seed-selection","verify-selection","verify-shared-gui","prepare-delete-selected","delete-selected","verify-deleted-selection","reopen-deleted-gui","finish","abort"];
  assert.ok(path.basename(directory)==="commands"&&actions.includes(action),"Use the emitted commands directory and a declared action");
  const stat=await fs.lstat(directory);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink());
  const input={action,...(action==="finish"?{uiObserved:(process.argv[5]??"").split(",").filter(Boolean)}:{})};
  const name=Date.now()+"-"+randomUUID().slice(0,8)+".json",file=path.join(directory,name),response=path.join(path.dirname(directory),"responses",name);
  await fs.writeFile(file,JSON.stringify(input)+"\n",{flag:"wx",mode:0o600});
  console.log(JSON.stringify({submitted:true,action,requestFile:file,responseFile:response}));
  const deadline=performance.now()+45000;let result;
  while(performance.now()<deadline){
    try{result=JSON.parse(await fs.readFile(response,"utf8"));break;}
    catch(error){if(error.code!=="ENOENT"&&!(error instanceof SyntaxError))throw error;}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(result,"Control response timed out; inspect the printed response path before retrying");
  console.log(JSON.stringify(result));process.exit(result.ok?0:1);
}
assert.ok(supportedFullNode(),"supported Node baseline required");
assert.equal(process.platform,"win32","this fixture verifies the native Windows companion");
assert.ok(process.argv[2],"GUI candidate directory required");
const repo=fileURLToPath(new URL("../../",import.meta.url));
const candidate=path.resolve(process.argv[2]),args=process.argv.slice(3);
const option=name=>{const index=args.indexOf(name);return index<0?null:args[index+1];};
const scenario=option("--scenario")??"full",automated=args.includes("--automated-monitor");
assert.ok(["full","selection"].includes(scenario),"scenario must be full or selection");
const maximumMs=Number(option("--minutes")??20)*60000;
assert.ok(Number.isSafeInteger(maximumMs)&&maximumMs>=120000&&maximumMs<=1800000);
const baseDirectory=path.join(repo,".workspace","p0-verification");
const output=path.resolve(option("--output")??path.join(baseDirectory,"gui-demo-report.json"));
// A caller may select the project build directory to keep native Windows guard paths short.
const runtimeBase=path.resolve(option("--runtime-root")??baseDirectory);
await fs.mkdir(runtimeBase,{recursive:true});
const runId=randomUUID(),root=await fs.mkdtemp(path.join(runtimeBase,"g-"));
const home=path.join(root,"home"),allowed=path.join(root,"repository"),source=path.join(root,"source");
const commands=path.join(root,"commands"),responses=path.join(root,"responses"),artifactDirectory=path.join(allowed,"artifacts");
const title="GUI live P0",projectKey="gui-live-p0";
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=child=>child&&child.exitCode===null&&child.signalCode===null;
const id=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const report={kind:"actual-loopback-cli-gui-live",version:3,scenario,runId,startedAt:new Date().toISOString(),status:"starting",
  candidate:{mode:"gui",ephemeralTestTrust:true},requests:{mcp:{},direct:{}},checks:{},jobs:{},commands:[],
  limitations:["This fixture uses a newly spawned loopback Worker and ephemeral credentials, not production.",
    "UI appearance, focus and restored visible selection require the separate desktop observer.",
    "Window reopening is an explicit second CLI request to the existing owner; Core, host and both gated job types must remain unchanged.",
    "A stored passing job result proves the declared fixture script completed with stable inputs; UI observations are separate evidence."]};
let worker,runner,companionRequest,watcher,base,creds,config,stateDirectory,dbFile,currentCore,initialChildren=[],taskSessionId,workspaceId,workspaceRoot,initialEpoch;
let quit=false,dirty=true,wake=null,finished=false,clean=true,step="prepare",commandCount=0,mcpId=0;
const seen=new Set(),secrets=[];
const notify=()=>{dirty=true;wake?.();};
for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>{quit=true;notify();});
async function saveReport(){
  await fs.mkdir(path.dirname(output),{recursive:true});
  const temporary=output+".tmp";
  await fs.writeFile(temporary,JSON.stringify(report,null,2)+"\n");
  await fs.rename(temporary,output);
}
function safeError(error){
  const code=typeof error?.code==="string"&&/^[A-Za-z0-9_:-]{1,100}$/.test(error.code)?error.code:"fixture_failed";
  let message=String(error?.message??"Fixture failed").slice(0,1500);
  for(const secret of secrets)if(secret)message=message.split(secret).join("[redacted]");
  message=message.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi,"Bearer [redacted]");
  return {step,code,message};
}
async function waitFor(label,work,ms=30000){
  const until=performance.now()+ms;
  while(performance.now()<until){
    if(quit)throw new Error("fixture_stopped");
    try{const value=await work();if(value)return value;}catch(error){if(error.fatal)throw error;}
    await pause(250);
  }
  throw new Error(label+" timed out");
}
async function allocatePort(){
  const server=net.createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const value=server.address().port;await new Promise(resolve=>server.close(resolve));return value;
}
function stopTree(child){
  if(!alive(child))return;
  if(process.platform==="win32"){try{execFileSync("taskkill.exe",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});}catch{}}
  else child.kill("SIGTERM");
}
const environmentNames=new Set(["path","pathext","comspec","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all","number_of_processors","processor_architecture"]);
const childEnvironment=Object.fromEntries(Object.entries(process.env).filter(([name])=>environmentNames.has(name.toLowerCase())));
const adminToken="fixture-admin-"+randomUUID();secrets.push(adminToken);
childEnvironment.WRANGLER_SEND_METRICS="false";childEnvironment.CI="1";childEnvironment.TEST_ADMIN_TOKEN=adminToken;
async function direct(payload){
  const action=payload.action;report.requests.direct[action]=(report.requests.direct[action]??0)+1;
  const response=await fetch(base+"/relay?agentId="+config.agentId,{method:"POST",
    headers:{authorization:"Bearer "+creds.userToken,"content-type":"application/json"},
    body:JSON.stringify({payload}),signal:AbortSignal.timeout(20000)});
  const data=await response.json();
  if(!response.ok||data.payload?.ok===false)throw new Error("direct "+action+" failed: "+(data.payload?.error??response.status));
  return data.payload;
}
async function full(operation,input){
  report.requests.mcp[operation]=(report.requests.mcp[operation]??0)+1;
  const response=await fetch(base+"/mcp?key="+encodeURIComponent(creds.userToken),{method:"POST",
    headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
    body:JSON.stringify({jsonrpc:"2.0",id:++mcpId,method:"tools/call",params:{name:"full_session",arguments:{agentId:config.agentId,operation,input}}}),
    signal:AbortSignal.timeout(22000)});
  const body=await response.text(),line=body.split(/\r?\n/).find(value=>value.startsWith("data: "));
  const rpc=JSON.parse(line?line.slice(6):body);
  assert.ok(response.ok&&rpc.result?.content?.[0]?.text,"MCP "+operation+" response");
  const data=JSON.parse(rpc.result.content[0].text);
  assert.ok(rpc.result.isError!==true&&data.payload?.ok===true,"MCP "+operation+" failed: "+String(data.payload?.error??"unavailable"));
  return data.payload.result;
}
async function ready(){
  if(!alive(runner))throw Object.assign(new Error("fixture CLI exited"),{fatal:true});
  const value=await direct({action:"agent.config"}),caps=value.protocol?.capabilities??[];
  if(!["full.sessions","full.workspace.isolated","full.jobs","full.verification","full.diagnostics"].every(cap=>caps.includes(cap)))return null;
  return value;
}
async function launch(){
  runner=spawn(process.execPath,[path.join(repo,"scripts","full-packaging","fixture-remote.mjs"),"remote","--full","--plain"],{
    cwd:repo,env:{...childEnvironment,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"},
    stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});
  const status=await waitFor("verified GUI CLI",ready,60000),tree=await processTreeSnapshot(runner.pid);
  const core=tree.processes.find(process=>process.pid===status.connection?.processId);
  assert.ok(core&&core.birth,"Core process birth identity must be observable");
  currentCore={pid:core.pid,birth:core.birth,connection:status.connection};
  const children=tree.processes.filter(process=>process.ppid===core.pid);
  const hosts=children.filter(process=>process.imageName?.toLowerCase()==="node.exe");
  const guis=children.filter(process=>process.imageName?.toLowerCase()==="chat-relay-full-desktop.exe");
  assert.equal(hosts.length,1,"identify the Full host by authenticated Core parent and image basename");
  assert.equal(guis.length,1,"identify this fixture GUI by authenticated Core parent and image basename");
  initialChildren=[hosts[0],guis[0]].map(process=>({pid:process.pid,birth:process.birth,imageName:process.imageName}));
  return {runnerPid:runner.pid,corePid:core.pid,hostPid:hosts[0].pid,guiPid:guis[0].pid,coreChildCount:children.length};
}
async function stopRunner(){
  if(alive(runner)){
    if(runner.connected)runner.disconnect();else runner.kill("SIGTERM");
    const until=performance.now()+25000;
    while(alive(runner)&&performance.now()<until)await pause(100);
    assert.equal(alive(runner),false,"managed CLI exit must be observed");
    assert.equal(runner.exitCode,0,"managed CLI must drain cleanly");
  }
  if(dbFile){
    const until=performance.now()+10000;let released=false;
    while(performance.now()<until){
      try{const db=new DatabaseSync(dbFile,{readOnly:true});try{released=db.prepare("SELECT epoch FROM store_owner WHERE id=1").get()?.epoch===null;}finally{db.close();}}catch(error){if(error.code==="ENOENT"){released=true;break;}}
      if(released)break;await pause(100);
    }
    assert.equal(released,true,"sole store owner release must be observed");
  }
  runner=null;
}
async function selected(){
  if(!taskSessionId){
    const created=await full("full.session.ensure",{intent:"create",title,projectKey,idempotencyKey:"monitor-demo"});
    assert.equal(created.acknowledged,true);taskSessionId=created.session.taskSessionId;
    await full("full.workspace.ensure",{taskSessionId,kind:"git",mode:"isolated",repoPath:allowed});
  }
  const listed=await full("full.session.list",{limit:32});
  assert.equal(listed.next,null,"fixture session set must fit one page");
  const matches=listed.items.filter(session=>session.title===title&&session.projectKey===projectKey);
  assert.equal(matches.length,1,"create exactly one named session through MCP");
  const selectedId=matches[0].taskSessionId;assert.ok(id(selectedId));
  if(taskSessionId)assert.equal(selectedId,taskSessionId);else taskSessionId=selectedId;
  const snapshot=await full("full.session.snapshot",{taskSessionId});
  assert.equal(snapshot.workspace?.mode,"isolated","MCP must explicitly bind the default isolated worktree");
  assert.equal(snapshot.workspace?.state,"ready");
  workspaceId=snapshot.workspace.workspaceId;assert.ok(id(workspaceId));
  workspaceRoot=path.join(allowed,".workspace","worktrees","full-"+workspaceId);
  assert.equal(await fs.readFile(path.join(workspaceRoot,"fixture.txt"),"utf8"),"GUI fixture\n");
  if(initialEpoch)assert.equal(snapshot.cursor.producerEpoch,initialEpoch);else initialEpoch=snapshot.cursor.producerEpoch;
  report.checks.sessionCreatedThroughMcp=true;report.checks.isolatedWorkspaceBoundThroughMcp=true;
  report.session={taskSessionId,workspaceId,mode:"isolated",revision:snapshot.session.revision};
  return snapshot;
}
async function sameCore(){
  const status=await ready(),tree=await processTreeSnapshot(runner.pid);
  assert.equal(status.connection.processId,currentCore.pid,"Core PID changed");
  assert.ok(tree.processes.some(process=>process.pid===currentCore.pid&&process.birth===currentCore.birth),"Core birth identity changed");
  assert.equal(status.connection.reconnectCount,currentCore.connection.reconnectCount);
  assert.equal(status.connection.serverConnectionGeneration,currentCore.connection.serverConnectionGeneration);
  return tree;
}
async function legacyStatus(){
  assert.ok(report.legacy?.sessionId,"start the legacy terminal phase first");
  return direct({action:"terminal.read.compact",sessionId:report.legacy.sessionId,afterSeq:0,maxChars:1000,outputMode:"tail",outputChars:1000,waitMs:0});
}
async function nativeDrive(actions=[],expect={}){
  const gui=initialChildren[1];
  const matches=(await fs.readdir(path.join(home,"full-cache"),{recursive:true})).filter(name=>name.replaceAll("\\","/").endsWith("/gui/chat-relay-full-desktop.exe"));
  assert.equal(matches.length,1,"unique installed GUI image");
  const plan=path.join(root,"native-plan-"+randomUUID()+".json");
  await fs.writeFile(plan,JSON.stringify({pid:gui.pid,binary:path.join(home,"full-cache",matches[0]),actions,expect}));
  try{
    const observed=await new Promise((resolve,reject)=>execFile("powershell.exe",["-NoProfile","-NonInteractive","-File",path.join(repo,"scripts/full-packaging/native-state-driver.ps1"),"-PlanPath",plan],{encoding:"utf8",windowsHide:true,timeout:22000},(error,stdout,stderr)=>{if(error)reject(Error("native observation: "+stdout+" "+stderr));else resolve(JSON.parse(stdout));}));
    assert.equal(observed.ok,true);(report.nativeObservations??=[]).push(observed);return observed;
  }finally{await fs.rm(plan,{force:true});}
}
async function selectMonitor(taskId){
  const listed=await full("full.session.list",{limit:32});
  await nativeDrive([{type:"click",id:114}],{rowsCount:listed.items.length,visible:[102],missing:[110,111,112,113,131,140,142,144,146,148,150,154]});
  const index=listed.items.findIndex(s=>s.taskSessionId===taskId);assert.ok(index>=0);
  await nativeDrive([{type:"select",id:102,index}],{detailContains:[taskId]});
}
async function reopenCompanion(which){
  const deleted=which==="deleted";
  if(deleted){
    assert.equal(report.checks.deletedSelectionCleared,true);
    await nativeDrive([{type:"hidden"}]);
  }
  const before=await sameCore(),[host,previousGui]=initialChildren;
  assert.ok(before.processes.some(process=>process.pid===previousGui.pid&&process.birth===previousGui.birth),"hidden monitor must remain alive");
  const beforeJob=deleted?null:which==="legacy"?await legacyStatus():await statusOf("continuity");
  if(!deleted){
    assert.equal(which==="legacy"?beforeJob.status:beforeJob.state,"running");
    if(which!=="legacy")assert.equal(beforeJob.liveOwner,true);
  }
  companionRequest=spawn(process.execPath,[path.join(repo,"scripts","full-packaging","fixture-remote.mjs"),"remote","--full","--plain"],{
    cwd:repo,env:{...childEnvironment,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"},
    stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});
  await waitFor("explicit existing-owner GUI reopen",()=>!alive(companionRequest),15000);
  assert.equal(companionRequest.exitCode,0,"second CLI must acknowledge reopening and exit");
  await nativeDrive([{type:"visible"}]);
  const tree=await sameCore();
  assert.ok(tree.processes.some(process=>process.pid===host.pid&&process.birth===host.birth),"Full host changed");
  const gui=tree.processes.find(process=>process.pid===previousGui.pid&&process.birth===previousGui.birth);
  assert.ok(gui,"show the same GUI, not another process");
  assert.equal(tree.processes.filter(process=>process.ppid===currentCore.pid&&process.imageName?.toLowerCase()==="chat-relay-full-desktop.exe").length,1);
  const snapshot=await full("full.session.snapshot",{taskSessionId:deleted?report.selection.ids[0]:taskSessionId});
  assert.equal(snapshot.cursor.producerEpoch,deleted?report.deletion.ownerEpoch:initialEpoch);
  const afterJob=deleted?null:which==="legacy"?await legacyStatus():await statusOf("continuity");
  if(!deleted){
    assert.equal(which==="legacy"?afterJob.status:afterJob.state,"running");
    if(which!=="legacy")assert.equal(afterJob.liveOwner,true);
  }
  const result={corePid:currentCore.pid,coreBirth:currentCore.birth,hostPid:host.pid,hostBirth:host.birth,previousGuiPid:previousGui.pid,
    guiPid:gui.pid,guiBirth:gui.birth,hostEpochUnchanged:true,connectionUnchanged:true,...(!deleted?{jobStillRunning:true}:{}),
    persistedSelection:await selectionState(deleted?"":taskSessionId)};
  if(deleted){
    report.checks.sameCoreDuringDeletedSelectionReopen=true;report.checks.sameHostDuringDeletedSelectionReopen=true;
    report.checks.deletedSelectionPreservedOnReopen=true;report.deletion.reopened=result;return result;
  }
  report.checks.selectionFilePreserved=true;
  if(which==="legacy"){report.checks.legacyReopenedWhileRunning=true;report.legacy.reopened=result;}
  else{report.checks.windowReopenedWhileOwnedJobRunning=true;report.checks.sameCoreDuringWindowReopen=true;report.checks.sameHostDuringWindowReopen=true;report.reopened=result;}
  return result;
}
async function statusOf(which){
  const job=report.jobs[which];assert.ok(job,"start "+which+" job first");
  const result=await full("full.job.status",{taskSessionId,jobId:job.jobId});
  return {jobId:result.job.jobId,state:result.job.state,exitCode:result.job.exitCode??null,liveOwner:result.liveOwner===true};
}
async function launchJob(which){
  await selected();
  if(report.jobs[which])return {...await statusOf(which),retry:true};
  const isContinuity=which==="continuity";
  if(isContinuity)assert.equal(report.checks.cancelConfirmed,true,"observe MCP cancellation before starting continuity job");
  const command="node demo-job.mjs "+(isContinuity?"continuity":"cancel")+"; exit $LASTEXITCODE";
  if(isContinuity){
    const refreshed=await full("full.intelligence.refresh",{taskSessionId});assert.equal(refreshed.published,true);
    const snapshot=await full("full.session.snapshot",{taskSessionId});
    const planned=await full("full.verification.plan",{taskSessionId,expectedRevision:snapshot.session.revision,
      requirements:[{requirementId:"fixture-completion",title:"The fixed fixture script completes with stable input"}],
      checks:[{checkId:"gui-continuity",title:"Owned fixture process",requirementIds:["fixture-completion"],mandatory:true,command,timeoutMs:330000,paths:["demo-job.mjs"]}],
      risk:"normal",knownImplementationComplete:true,staticReviewComplete:true});
    assert.equal(planned.eligibleForExecution,true);
  }
  const launched=await full("full.job.start",{taskSessionId,idempotencyKey:"gui-"+which,command,timeoutMs:330000,
    ...(isContinuity?{verificationCheckId:"gui-continuity"}:{})});
  report.jobs[which]={jobId:launched.job.jobId,startedAt:new Date().toISOString()};
  const running=await waitFor(which+" running",async()=>{const status=await statusOf(which);return status.state==="running"&&status.liveOwner?status:null;},15000);
  const output=await full("full.job.read",{taskSessionId,jobId:launched.job.jobId});
  report.jobs[which].outputStarted=(output.chunks??[]).some(chunk=>chunk.text?.includes("gui job started"));
  return running;
}
async function selectionState(expectedTaskSessionId=taskSessionId){
  const raw=await fs.readFile(path.join(stateDirectory,"gui-selection.json"),"utf8");assert.ok(Buffer.byteLength(raw)<2048);
  const state=JSON.parse(raw);
  const scope=createHash("sha256").update(JSON.stringify([creds.user.id,config.agentId])).digest("hex").slice(0,32);
  assert.equal(state.scope,scope);assert.equal(state.selected,expectedTaskSessionId);
  return {scopeMatches:true,selectedTaskMatches:true,tab:Number.isInteger(state.tab)?state.tab:null};
}
function selectionRows(){
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try{return report.selection.ids.map(taskSessionId=>({
    taskSessionId,
    bindings:db.prepare("SELECT count(*) AS n FROM bindings WHERE session_id=?").get(taskSessionId).n,
    jobs:db.prepare("SELECT count(*) AS n FROM jobs WHERE session_id=?").get(taskSessionId).n,
    history:db.prepare("SELECT count(*) AS n FROM history WHERE session_id=?").get(taskSessionId).n,
    workspaces:db.prepare("SELECT count(*) AS n FROM workspaces WHERE session_id=?").get(taskSessionId).n,
    guiResumeRequests:db.prepare("SELECT count(*) AS n FROM requests WHERE session_id=? AND request_key LIKE 'gui-%'").get(taskSessionId).n
  }));}finally{db.close();}
}
async function selectionCommand(action){
  if(action==="seed-selection"){
    assert.ok(!report.selection,"selection fixture already seeded; use the recorded IDs instead of creating duplicates");
    const ids=[];
    for(let index=0;index<2;index++){
      const created=await full("full.session.ensure",{intent:"create",title:"GUI duplicate P0",projectKey:"gui-duplicate-p0",idempotencyKey:"selection-seed-"+index});
      assert.equal(created.acknowledged,true);ids.push(created.session.taskSessionId);
    }
    assert.notEqual(ids[0],ids[1]);
    const hinted=await full("full.session.ensure",{intent:"ensure",title:"GUI duplicate P0",projectKey:"gui-duplicate-p0",idempotencyKey:"selection-ambiguous"});
    assert.equal(hinted.acknowledged,false);assert.equal(hinted.disposition,"choose-session");
    assert.deepEqual(new Set(hinted.candidates.map(item=>item.taskSessionId)),new Set(ids));
    const sharedPath=path.join(allowed,".workspace","shared","gui-selected");
    await fs.mkdir(path.dirname(sharedPath),{recursive:true});
    execFileSync("git",["-C",allowed,"worktree","add","-b","gui-shared",sharedPath],{stdio:"ignore",windowsHide:true});
    report.selection={ids,expectedResumeTaskId:ids[1],ambiguousDisposition:hinted.disposition,sharedPath};
    const before=selectionRows();
    const launched=await direct({action:"terminal.start",cwd:allowed,command:"[Console]::WriteLine('unassigned GUI selection fixture')"});
    assert.ok(launched.sessionId);
    const terminal=await waitFor("unassigned Core terminal completion",async()=>{
      const value=await direct({action:"terminal.read.compact",sessionId:launched.sessionId,afterSeq:0,maxChars:1000,outputMode:"tail",outputChars:1000,waitMs:0});
      return value.status==="exited"?value:null;
    },15000);
    assert.equal(terminal.exitCode,0);
    assert.deepEqual(selectionRows(),before,"unscoped terminal activity must not enter either same-title session");
    report.selection.baseline=before;report.selection.unassignedTerminal={sessionId:launched.sessionId,status:terminal.status,exitCode:terminal.exitCode};
    report.checks.ambiguousHintRequiresChoice=true;
    return {ids,expectedResumeTaskId:ids[1],title:"GUI duplicate P0",projectKey:"gui-duplicate-p0",sharedPath,ambiguousDisposition:"choose-session",
      next:"Select the exact expected ID in the monitor; then use verify-selection."};
  }
  assert.ok(report.selection,"seed-selection is required");
  if(action==="verify-selection"){
    await selectionState(report.selection.expectedResumeTaskId);
    const rows=selectionRows(),chosen=rows.find(row=>row.taskSessionId===report.selection.expectedResumeTaskId),other=rows.find(row=>row.taskSessionId!==report.selection.expectedResumeTaskId);
    assert.deepEqual(rows,report.selection.baseline,"GUI selection must not mutate tasks");
    report.checks.explicitGuiSelectionPersisted=true;report.checks.unassignedActivityNotAdopted=true;report.selection.afterResume=rows;
    const created=await full("full.session.ensure",{intent:"create",title:"GUI shared P0",projectKey:"gui-duplicate-p0",idempotencyKey:"monitor-shared"});
    await full("full.workspace.ensure",{taskSessionId:created.session.taskSessionId,kind:"git",mode:"shared",repoPath:allowed,sharedPath:report.selection.sharedPath});
    return {selectedTaskSessionId:chosen.taskSessionId,otherTaskSessionId:other.taskSessionId,explicitResumeRequests:0,sharedTaskSessionId:created.session.taskSessionId,unassignedActivityNotAdopted:true,
      next:"MCP created the shared task. Select it in the monitor, then verify-shared-gui."};
  }
  if(action==="verify-shared-gui"){
    assert.equal(report.checks.explicitGuiSelectionPersisted,true);
    const listed=await full("full.session.list",{limit:32});
    const matches=listed.items.filter(session=>session.title==="GUI shared P0"&&session.projectKey==="gui-duplicate-p0");
    assert.equal(matches.length,1,"create exactly one new shared task through MCP");
    const sharedId=matches[0].taskSessionId;
    assert.ok(!report.selection.ids.includes(sharedId));
    await selectionState(sharedId);
    const snapshot=await full("full.session.snapshot",{taskSessionId:sharedId});
    assert.equal(snapshot.workspace?.workspaceKind,"git");assert.equal(snapshot.workspace?.mode,"shared");assert.equal(snapshot.workspace?.state,"ready");
    const read=await full("full.workspace.read",{taskSessionId:sharedId,relativePath:"fixture.txt"});
    assert.equal(read.content,"GUI fixture\n");assert.equal(read.provenance,"core-observed-file-read");
    assert.deepEqual(selectionRows(),report.selection.afterResume,"shared task creation must not bind or adopt activity into either duplicate");
    report.selection.shared={taskSessionId:sharedId,workspaceId:snapshot.workspace.workspaceId,kind:"git",mode:"shared",state:"ready"};
    report.checks.sharedWorkspaceBoundThroughMcp=true;
    return {...report.selection.shared,scopedReadPassed:true,duplicateTasksUnchanged:true};
  }
  throw new Error("unsupported selection fixture action");
}
async function deletionCommand(action){
  assert.equal(report.checks.sharedWorkspaceBoundThroughMcp,true,"complete the actual shared-workspace selection journey first");
  const selectedId=report.selection.shared.taskSessionId;
  if(action==="prepare-delete-selected"){
    assert.ok(!report.deletion,"deletion fixture already prepared; inspect its recorded receipt instead of replaying it");
    assert.ok((await ready()).protocol.capabilities.includes("full.sessions.lifecycle"),"lifecycle capability required");
    await selectionState(selectedId);
    const marker="GUI_DELETE_OUTPUT";
    const launched=await full("full.job.start",{taskSessionId:selectedId,idempotencyKey:"gui-delete-output",
      command:"[Console]::WriteLine('GUI_DELETE_OUTPUT'); exit 0",timeoutMs:10000});
    const stopped=await waitFor("selected deletion fixture job completion",async()=>{
      const value=await full("full.job.status",{taskSessionId:selectedId,jobId:launched.job.jobId});
      return value.job?.state==="exited"&&!value.liveOwner?value:null;
    },15000);
    assert.equal(stopped.job.exitCode,0);
    const output=await full("full.job.read",{taskSessionId:selectedId,jobId:launched.job.jobId});
    assert.ok((output.chunks??[]).map(chunk=>chunk.text??"").join("").includes(marker),"real retained job output must exist before deletion");
    const before=await full("full.session.snapshot",{taskSessionId:selectedId});
    await full("full.task.status",{taskSessionId:selectedId,expectedRevision:before.session.revision,status:"completed"});
    const completed=await full("full.session.snapshot",{taskSessionId:selectedId});
    assert.equal(completed.session.status,"completed");
    const pages=[],seen=new Set();let cursor;
    do{
      const page=await full("full.session.export",{taskSessionId:selectedId,confirmed:true,...(cursor?{cursor}:{})});
      assert.equal(page.format,"chat-relay.session-export");assert.equal(page.version,1);
      assert.equal(page.taskSessionId,selectedId);assert.equal(page.ownerEpoch,completed.cursor.producerEpoch);
      assert.ok(Buffer.byteLength(JSON.stringify(page))<=49152);assert.equal(page.complete,page.nextCursor===null);
      if(pages.length)assert.equal(page.exportId,pages[0].exportId);
      pages.push(page);cursor=page.nextCursor;
      assert.ok(pages.length<=8,"small retained metadata fixture must remain bounded");
      if(cursor){assert.ok(!seen.has(cursor));seen.add(cursor);}
    }while(cursor);
    const publicWorkspace=pages.find(page=>page.section==="workspace")?.items[0];
    assert.equal(publicWorkspace?.workspaceId,report.selection.shared.workspaceId);
    for(const name of ["rootRef","primaryRootRef","baselineStatusFingerprint"])assert.equal(Object.hasOwn(publicWorkspace,name),false);
    const serialized=JSON.stringify(pages);
    assert.equal(serialized.includes(marker),false,"export must omit raw retained job output");
    assert.equal(serialized.includes(report.selection.sharedPath),false,"export must omit private workspace roots");
    report.deletion={taskSessionId:selectedId,jobId:launched.job.jobId,outputMarker:marker,ownerEpoch:completed.cursor.producerEpoch,
      expectedRevision:completed.session.revision,
      exported:{format:pages[0].format,exportId:pages[0].exportId,pages:pages.length,sections:pages.map(page=>page.section),
        complete:pages.at(-1).complete,maxPageBytes:Math.max(...pages.map(page=>Buffer.byteLength(JSON.stringify(page)))),
        retainedCounts:pages[0].retention.counts,omissions:pages[0].omissions,sha256:createHash("sha256").update(serialized).digest("hex")}};
    report.checks.deletionFixtureOutputProduced=true;report.checks.sessionExportedBeforeDelete=true;
    return {...report.deletion,next:"Observe the selected completed job's retained output in the GUI, then explicitly request delete-selected."};
  }
  assert.ok(report.deletion?.exported?.complete,"prepare and export the selected terminal session first");
  if(action==="delete-selected"){
    assert.ok(!report.deletion.acknowledgement,"deletion already acknowledged; inspect its receipt instead of replaying the mutation");
    await selectionState(selectedId);
    const result=await full("full.session.delete",{taskSessionId:selectedId,confirmed:true,expectedRevision:report.deletion.expectedRevision});
    assert.deepEqual(result,{acknowledged:true,taskSessionId:selectedId,deletion:"logical",workspaceFilesDeleted:false,forensicErasure:false});
    report.deletion.acknowledgement=result;report.deletion.committedAt=new Date().toISOString();
    const listed=await full("full.session.list",{limit:32});
    assert.equal(listed.items.some(session=>session.taskSessionId===selectedId),false);
    assert.equal(await fs.readFile(path.join(report.selection.sharedPath,"fixture.txt"),"utf8"),"GUI fixture\n");
    assert.deepEqual(selectionRows(),report.selection.afterResume,"logical deletion must not mutate either unrelated duplicate task");
    report.checks.sessionDeletedWithExplicitConfirmation=true;report.checks.deletedWorkspaceFilesPreserved=true;
    return {...result,unrelatedTasksUnchanged:true};
  }
  assert.equal(report.checks.sessionDeletedWithExplicitConfirmation,true);
  if(action==="verify-deleted-selection"){
    await waitFor("deleted saved selection cleared by the actual GUI",()=>selectionState(""),15000);
    const tree=await sameCore(),host=initialChildren[0];
    assert.ok(tree.processes.some(process=>process.pid===host.pid&&process.birth===host.birth),"deletion must not restart the Full host");
    const survivor=await full("full.session.snapshot",{taskSessionId:report.selection.ids[0]});
    assert.equal(survivor.cursor.producerEpoch,report.deletion.ownerEpoch);
    report.checks.deletedSelectionCleared=true;
    return {savedSelectionEmpty:true,coreUnchanged:true,hostUnchanged:true,hostEpochUnchanged:true};
  }
  if(action==="reopen-deleted-gui")return reopenCompanion("deleted");
  throw new Error("unsupported deletion fixture action");
}
async function command(action,input){
  if(["seed-selection","verify-selection","verify-shared-gui"].includes(action))return selectionCommand(action);
  if(["prepare-delete-selected","delete-selected","verify-deleted-selection","reopen-deleted-gui"].includes(action))return deletionCommand(action);
  if(action==="inspect"){
    const snapshot=await selected(),diagnostics=await full("full.diagnostics.snapshot",{taskSessionId});
    return {taskSessionId,revision:snapshot.session.revision,workspace:report.session,jobCount:snapshot.jobs?.length??0,gates:diagnostics.gates,
      selection:"Select the task in the monitor to inspect it"};
  }
  if(action==="start-cancel-job")return launchJob("cancel");
  if(action==="verify-cancelled"){
    await full("full.job.cancel",{taskSessionId,jobId:report.jobs.cancel.jobId});
    const stopped=await waitFor("MCP requested cancellation",async()=>{const state=await statusOf("cancel");return state.state==="cancelled"&&!state.liveOwner?state:null;},20000);
    report.checks.cancelConfirmed=true;report.jobs.cancel.final=stopped;return stopped;
  }
  if(action==="start-continuity-job")return launchJob("continuity");
  if(action==="verify-window-closed"){
    assert.ok(report.jobs.continuity,"continuity job required");
    if(report.checks.windowClosedWhileOwnedJobRunning)return {...report.continuity,retry:true};
    await nativeDrive([{type:"hidden"}]);
    const tree=await waitFor("hidden GUI remains alive",async()=>{
      const observed=await sameCore();
      const [host,gui]=initialChildren;
      const remains=before=>observed.processes.some(after=>after.pid===before.pid&&after.birth===before.birth);
      return remains(host)&&remains(gui)?observed:null;
    },15000);
    const state=await statusOf("continuity");
    assert.equal(state.state,"running");assert.equal(state.liveOwner,true);
    const snapshot=await full("full.session.snapshot",{taskSessionId});assert.equal(snapshot.cursor.producerEpoch,initialEpoch);
    report.checks.windowClosedWhileOwnedJobRunning=true;report.checks.sameCoreDuringWindowClose=true;report.checks.sameHostDuringWindowClose=true;
    report.continuity={corePid:currentCore.pid,coreBirth:currentCore.birth,managedProcessCountAfterClose:tree.count,closedAt:new Date().toISOString(),jobAtClose:state,
      persistedSelection:await selectionState()};
    return {...state,releaseWritten:false,coreUnchanged:true,hostUnchanged:true};
  }
  if(action==="reopen-gui"){
    assert.equal(report.checks.windowClosedWhileOwnedJobRunning,true,"observe GUI close before reopening");
    return reopenCompanion("full");
  }
  if(action==="await-complete"){
    assert.equal(report.checks.windowReopenedWhileOwnedJobRunning,true,"reopen the GUI on the same Core while the owned job is running");
    await fs.writeFile(path.join(workspaceRoot,"gui-job-release.txt"),"release\n",{flag:"wx"}).catch(error=>{if(error.code!=="EEXIST")throw error;});
    const stopped=await waitFor("owned completion after GUI close",async()=>{const state=await statusOf("continuity");return state.state==="exited"&&!state.liveOwner?state:null;},30000);
    assert.equal(stopped.exitCode,0);await sameCore();
    assert.equal(await fs.readFile(path.join(workspaceRoot,"gui-job-completed.txt"),"utf8"),"completed\n");
    const launches=(await fs.readFile(path.join(workspaceRoot,"gui-job-launches.txt"),"utf8")).trim().split(/\r?\n/);
    assert.deepEqual(launches,["cancel","continuity"],"the two jobs must execute once each");
    const snapshot=await full("full.session.snapshot",{taskSessionId});assert.equal(snapshot.cursor.producerEpoch,initialEpoch);
    const recorded=await full("full.verification.record",{taskSessionId,jobId:report.jobs.continuity.jobId,expectedRevision:snapshot.session.revision});
    assert.equal(recorded.evidence.outcome,"pass");
    report.evidence={evidenceId:recorded.evidence.evidenceId,outcome:recorded.evidence.outcome};
    report.jobs.continuity.final=stopped;report.checks.ownedJobCompletedAfterClose=true;report.checks.noJobReplay=true;report.checks.durableEvidenceRecorded=true;
    return {job:stopped,evidence:report.evidence,coreUnchanged:true,launchCount:launches.length};
  }
  if(action==="start-legacy-job"){
    assert.equal(report.checks.ownedJobCompletedAfterClose,true,"finish the Full job before starting an independent Core terminal");
    const tree=await sameCore(),gui=initialChildren[1];
    assert.ok(tree.processes.some(process=>process.pid===gui.pid&&process.birth===gui.birth),"GUI must be connected for the legacy phase");
    if(report.legacy)return {...await legacyStatus(),retry:true};
    const began=path.join(allowed,"legacy-gui-started.txt"),release=path.join(allowed,"legacy-gui-release.txt"),marker=path.join(allowed,"legacy-gui-complete.txt");
    const ps=value=>"'"+value.replaceAll("'","''")+"'";
    const launched=await direct({action:"terminal.start",cwd:allowed,command:"[IO.File]::WriteAllText("+ps(began)+",'started'); $fixtureDeadline=[DateTime]::UtcNow.AddSeconds(180); while(-not [IO.File]::Exists("+ps(release)+")){if([DateTime]::UtcNow -gt $fixtureDeadline){exit 91}; Start-Sleep -Milliseconds 100}; [IO.File]::WriteAllText("+ps(marker)+",'survived')"});
    assert.ok(launched.sessionId);report.legacy={sessionId:launched.sessionId,startedAt:new Date().toISOString()};
    await waitFor("independent Core terminal running",async()=>await fs.readFile(began,"utf8")==="started");
    const state=await legacyStatus();assert.equal(state.status,"running");
    report.checks.legacyStartedWithGui=true;
    return {sessionId:state.sessionId,status:state.status};
  }
  if(action==="verify-legacy-window-closed"){
    assert.equal(report.checks.legacyStartedWithGui,true);
    const [host,gui]=initialChildren;
    await nativeDrive([{type:"hidden"}]);
    await waitFor("GUI hidden while independent Core terminal remains",async()=>{
      const tree=await sameCore();
      return tree.processes.some(process=>process.pid===host.pid&&process.birth===host.birth)&&tree.processes.some(process=>process.pid===gui.pid&&process.birth===gui.birth);
    },15000);
    const state=await legacyStatus();assert.equal(state.status,"running");
    const snapshot=await full("full.session.snapshot",{taskSessionId});assert.equal(snapshot.cursor.producerEpoch,initialEpoch);
    report.checks.legacySurvivedWindowClose=true;report.checks.legacyControlRemainedUsable=true;
    return {sessionId:state.sessionId,status:state.status,coreUnchanged:true,hostUnchanged:true};
  }
  if(action==="reopen-legacy-gui"){
    assert.equal(report.checks.legacySurvivedWindowClose,true);
    return reopenCompanion("legacy");
  }
  if(action==="complete-legacy-job"){
    assert.equal(report.checks.legacyReopenedWhileRunning,true);
    await fs.writeFile(path.join(allowed,"legacy-gui-release.txt"),"release\n",{flag:"wx"}).catch(error=>{if(error.code!=="EEXIST")throw error;});
    const stopped=await waitFor("independent Core terminal completion after GUI reopen",async()=>{const state=await legacyStatus();return state.status==="exited"?state:null;},30000);
    assert.equal(stopped.exitCode,0);assert.equal(await fs.readFile(path.join(allowed,"legacy-gui-complete.txt"),"utf8"),"survived");
    await sameCore();report.checks.legacyCompletedAfterReopen=true;report.legacy.final={status:stopped.status,exitCode:stopped.exitCode};
    return report.legacy.final;
  }
  if(action==="restart-runtime"){
    assert.equal(report.checks.ownedJobCompletedAfterClose,true,"complete owned work before intentional CLI restart");
    if(report.legacy)assert.equal(report.checks.legacyCompletedAfterReopen,true,"finish the independent terminal before restarting Core");
    const persisted=await selectionState(),oldCore=currentCore.pid,oldEpoch=initialEpoch;
    await stopRunner();const processes=await launch();
    const snapshot=await full("full.session.snapshot",{taskSessionId});
    assert.notEqual(snapshot.cursor.producerEpoch,oldEpoch);assert.notEqual(currentCore.pid,oldCore);
    assert.ok(snapshot.session.facts.evidence.some(item=>item.evidenceId===report.evidence.evidenceId));
    const job=snapshot.jobs.find(item=>item.jobId===report.jobs.continuity.jobId);
    assert.equal(job.state,"exited");assert.equal(job.exitCode,0);
    initialEpoch=snapshot.cursor.producerEpoch;
    report.checks.durableEvidenceSurvivedRestart=true;report.checks.selectionFilePreserved=true;
    report.runtimeRestart={processes,persistedSelection:persisted,selectionAfterLaunch:await selectionState(),visualSelectionConfirmation:"pending separate desktop observation"};
    return report.runtimeRestart;
  }
  if(action==="verify-artifact-gui"){
    const created=await full("full.session.ensure",{intent:"create",title:"GUI artifact P0",projectKey:"gui-artifact-p0",idempotencyKey:"monitor-artifact"});
    await full("full.workspace.ensure",{taskSessionId:created.session.taskSessionId,kind:"artifact",mode:"isolated",artifactRoot:artifactDirectory});
    const listed=await full("full.session.list",{limit:32});
    const matches=listed.items.filter(session=>session.title==="GUI artifact P0"&&session.projectKey==="gui-artifact-p0");
    assert.equal(matches.length,1,"create the artifact task through MCP");
    const snapshot=await full("full.session.snapshot",{taskSessionId:matches[0].taskSessionId});
    assert.equal(snapshot.workspace?.workspaceKind,"artifact");assert.equal(snapshot.workspace.mode,"isolated");assert.equal(snapshot.workspace.state,"ready");
    assert.ok((await fs.readdir(artifactDirectory)).length>0,"artifact folder must be provisioned under the selected local directory");
    report.checks.artifactBoundThroughMcp=true;
    return {taskSessionId:matches[0].taskSessionId,workspaceId:snapshot.workspace.workspaceId,kind:"artifact",mode:"isolated",state:"ready"};
  }
  if(action==="seed-navigation"){
    assert.equal(report.checks.ownedJobCompletedAfterClose,true,"complete lifecycle observations before navigation data");
    assert.equal(report.checks.windowReopenedWhileOwnedJobRunning,true);
    for(let index=1;index<=36;index++){
      const label=String(index).padStart(2,"0");
      await full("full.session.ensure",{intent:"create",idempotencyKey:"navigation-"+label,title:"Navigation "+label+" · "+"งานยาว ".repeat(16),projectKey:"gui-navigation"});
    }
    const page=await full("full.session.list",{limit:32});
    assert.equal(page.items.length,32);assert.ok(page.next);
    report.checks.longListSeeded=true;
    return {seeded:36,visiblePage:page.items.length,hasNext:true};
  }
  if(action==="finish"){
    const lifecycleChecks=["sessionCreatedThroughMcp","isolatedWorkspaceBoundThroughMcp","cancelConfirmed","windowClosedWhileOwnedJobRunning","sameCoreDuringWindowClose",
      "sameHostDuringWindowClose","windowReopenedWhileOwnedJobRunning","sameCoreDuringWindowReopen","sameHostDuringWindowReopen",
      "ownedJobCompletedAfterClose","noJobReplay","durableEvidenceRecorded","selectionFilePreserved","legacyStartedWithGui",
      "legacySurvivedWindowClose","legacyControlRemainedUsable","legacyReopenedWhileRunning","legacyCompletedAfterReopen"];
    const selectionChecks=["ambiguousHintRequiresChoice","explicitGuiSelectionPersisted","unassignedActivityNotAdopted","sharedWorkspaceBoundThroughMcp"];
    const deletionChecks=["deletionFixtureOutputProduced","sessionExportedBeforeDelete","sessionDeletedWithExplicitConfirmation",
      "deletedWorkspaceFilesPreserved","deletedSelectionCleared","sameCoreDuringDeletedSelectionReopen","sameHostDuringDeletedSelectionReopen","deletedSelectionPreservedOnReopen"];
    const requiredChecks=[...(scenario==="selection"?selectionChecks:report.selection?[...lifecycleChecks,...selectionChecks]:lifecycleChecks),
      ...(report.deletion?deletionChecks:[])];
    assert.ok(requiredChecks.every(key=>report.checks[key]===true),"required observed checks remain incomplete");
    const lifecycleObservations=["mcp-task","workspace-visible","running","output","cancelled","hidden-active","reopened-active","restored-selection","evidence","legacy-reopened"];
    const selectionObservations=["ambiguous-selection","shared-workspace","unassigned-isolation"];
    const requiredObservations=[...(scenario==="selection"?selectionObservations:report.selection?[...lifecycleObservations,...selectionObservations]:lifecycleObservations),
      ...(report.deletion?["deleted-output","deleted-selection-cleared","deleted-selection-reopened"]:[])];
    const allowedObservations=[...new Set([...requiredObservations,"empty","save-failure","keyboard","paging","search","redaction","maximized-layout","artifact"])];
    assert.ok(Array.isArray(input.uiObserved)&&input.uiObserved.length<=allowedObservations.length&&input.uiObserved.every(value=>allowedObservations.includes(value)));
    assert.ok(requiredObservations.every(value=>input.uiObserved.includes(value)),"desktop observer must confirm each required UI outcome");
    report.uiObservation={source:"separate desktop observer, explicitly reported",checks:[...input.uiObserved]};
    report.status="passed";finished=true;return {completed:true,reportFile:output};
  }
  if(action==="abort"){quit=true;return {stopping:true};}
  throw new Error("unsupported fixture command");
}
try{
  await Promise.all([home,allowed,source,commands,responses,artifactDirectory].map(directory=>fs.mkdir(directory,{recursive:true})));
  const raw=JSON.parse(await fs.readFile(path.join(candidate,"manifest.unsigned.json"),"utf8"));
  assert.equal(raw.metadata.mode,"gui");assert.equal(raw.platform,process.platform);assert.equal(raw.arch,process.arch);
  assert.ok(raw.capabilities.includes("full.jobs")&&raw.capabilities.includes("full.verification"));
  const archive=await fs.readFile(path.join(candidate,"artifact.tar"));
  report.candidate.version=raw.version;report.candidate.sha256=createHash("sha256").update(archive).digest("hex");
  const {privateKey,publicKey}=generateKeyPairSync("ed25519"),payload=Buffer.from(JSON.stringify(raw));
  await fs.writeFile(path.join(source,"manifest.json"),JSON.stringify({keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,privateKey).toString("base64")}));
  await fs.writeFile(path.join(source,"artifact.tar"),archive);
  await fs.writeFile(path.join(home,"fixture-release.json"),JSON.stringify({guiVersion:raw.version,guiSourceDirectory:source,trustedKeys:{fixture:publicKey.export({type:"spki",format:"pem"})}}));
  await fs.writeFile(path.join(allowed,".gitignore"),".workspace/\n");
  await fs.writeFile(path.join(allowed,"fixture.txt"),"GUI fixture\n");
  await fs.writeFile(path.join(allowed,"demo-job.mjs"),[
    "import fs from 'node:fs/promises';",
    "const mode=process.argv[2]; if(!['cancel','continuity'].includes(mode))process.exit(90);",
    "await fs.appendFile('gui-job-launches.txt',mode+'\\n'); console.log('gui job started: '+mode); console.log('access_token=fixture-display-marker');",
    "const until=Date.now()+300000; let released=false;",
    "while(Date.now()<until){ if(mode==='continuity'){try{await fs.access('gui-job-release.txt');released=true;break;}catch{}} await new Promise(r=>setTimeout(r,250)); }",
    "if(!released)process.exit(91);",
    "await fs.writeFile('gui-job-completed.txt','completed\\n'); console.log('gui job completed');"
  ].join("\n")+"\n");
  const git=(...values)=>execFileSync("git",["-C",allowed,...values],{stdio:"ignore",windowsHide:true});
  git("init","-b","main");git("config","core.autocrlf","false");git("add",".");
  git("-c","user.name=GUI fixture","-c","user.email=fixture@example.invalid","commit","-m","GUI fixture");
  base="http://127.0.0.1:"+await allocatePort();
  const tokens={agent:"fixture-agent-"+randomUUID(),caller:"fixture-caller-"+randomUUID()};secrets.push(tokens.agent,tokens.caller);
  worker=spawn(process.execPath,[path.join(repo,"node_modules","wrangler","bin","wrangler.js"),"dev","--local","--ip","127.0.0.1","--port",new URL(base).port,
    "--persist-to",path.join(root,"worker"),"--var","AGENT_TOKEN:"+tokens.agent,"--var","CALLER_TOKEN:"+tokens.caller,"--var","ADMIN_TOKEN:"+adminToken,
    "--var","OPENAI_APPS_CHALLENGE:fixture-challenge"],{cwd:repo,env:childEnvironment,stdio:"ignore",windowsHide:true});
  step="loopback-worker";
  await waitFor("loopback Worker",async()=>(await fetch(base+"/admin/state",{headers:{authorization:"Bearer "+adminToken},signal:AbortSignal.timeout(2000)})).ok,45000);
  const previousAdmin=process.env.TEST_ADMIN_TOKEN;process.env.TEST_ADMIN_TOKEN=adminToken;
  try{creds=await provisionOperatorFixture(base,{userId:"gui-owner-"+runId.slice(0,8),name:"GUI fixture",agentId:"gui-live-"+runId.slice(0,8),agentName:"GUI live fixture"});}
  finally{if(previousAdmin===undefined)delete process.env.TEST_ADMIN_TOKEN;else process.env.TEST_ADMIN_TOKEN=previousAdmin;}
  secrets.push(creds.userToken,creds.agentToken);
  config={relayUrl:base,user:creds.user,agentId:creds.agent.id,agentName:"GUI live fixture",allowedRoots:allowed,terminalEnabled:true,desktopEnabled:false,credentialStorage:"file"};
  await fs.writeFile(path.join(home,"config.json"),JSON.stringify(config));
  await fs.writeFile(path.join(home,"secrets.json"),JSON.stringify({userToken:creds.userToken,agentToken:creds.agentToken}),{mode:0o600});
  stateDirectory=fullStateDirectory(home,config);dbFile=path.join(stateDirectory,"sessions.sqlite");
  step="gui-launch";report.initialProcesses=await launch();
  assert.equal((await full("full.session.list",{limit:32})).items.length,0,"new fixture starts without precreated sessions");
  report.instructions={scenario,title,projectKey,repositoryPath:allowed,artifactDirectoryPath:artifactDirectory,workspaceMode:"isolated",commandDirectory:commands,responseDirectory:responses};
  report.status="awaiting-ui";await saveReport();
  console.log(JSON.stringify({ready:true,reportFile:output,...report.instructions,...report.initialProcesses}));
  if(automated){
    assert.equal(scenario,"full");
    step="monitor-mcp-task";await command("inspect",{});await selectMonitor(taskSessionId);
    step="monitor-cancel";await command("start-cancel-job",{});
    await nativeDrive([],{detailContains:["Job: Running"]});
    await nativeDrive([{type:"click",id:122}],{detailContains:["gui job started: cancel","[redacted]"],detailAbsent:["fixture-display-marker"]});
    await command("verify-cancelled",{});await nativeDrive([],{detailContains:["Cancelled"]});
    await nativeDrive([{type:"click",id:120}]);
    step="monitor-continuity";await command("start-continuity-job",{});
    await nativeDrive([],{detailContains:["Job: Running"]});
    await nativeDrive([{type:"close"}]);await command("verify-window-closed",{});
    await command("reopen-gui",{});await nativeDrive([],{detailContains:[taskSessionId,"Job: Running"]});
    await command("await-complete",{});await nativeDrive([{type:"click",id:123}],{detailContains:["pass"]});
    step="monitor-legacy";await command("start-legacy-job",{});
    await nativeDrive([{type:"close"}]);await command("verify-legacy-window-closed",{});
    await command("reopen-legacy-gui",{});await command("complete-legacy-job",{});
    step="monitor-quit";await nativeDrive([{type:"quit"}]);
    await waitFor("confirmed local Quit stops supervisor",()=>!alive(runner),25000);
    assert.equal(runner.exitCode,0);report.checks.guiQuitStoppedRunner=true;
    await command("finish",{uiObserved:["mcp-task","workspace-visible","running","output","cancelled","hidden-active","reopened-active","restored-selection","evidence","legacy-reopened"]});
    report.uiObservation.source="owned native HWND controls and actual authenticated MCP fixture";
  }
  watcher=watch(commands,notify);watcher.on("error",()=>{quit=true;notify();});
  const deadline=performance.now()+maximumMs;
  while(!finished&&!quit&&performance.now()<deadline){
    dirty=false;
    const names=(await fs.readdir(commands)).filter(name=>/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.json$/.test(name)).sort();
    assert.ok(names.length<=64,"command directory cap");
    for(const name of names){
      if(seen.has(name))continue;
      seen.add(name);assert.ok(++commandCount<=64,"command processing cap");
      step=name;
      const result={file:name,at:new Date().toISOString(),ok:false};
      try{
        const file=path.join(commands,name),stat=await fs.lstat(file);
        assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=4096,"bounded plain command file required");
        const input=JSON.parse(await fs.readFile(file,"utf8"));
        assert.ok(input&&typeof input==="object"&&!Array.isArray(input)&&Object.keys(input).every(key=>["action","uiObserved"].includes(key)));
        assert.ok(typeof input.action==="string");
        result.action=input.action;result.value=await command(input.action,input);result.ok=true;
      }catch(error){result.error=safeError(error);}
      report.commands.push(result);await fs.writeFile(path.join(responses,name),JSON.stringify(result,null,2)+"\n");await saveReport();
      console.log(JSON.stringify({command:name,action:result.action,ok:result.ok,responseFile:path.join(responses,name)}));
      if(finished||quit)break;
    }
    if(!finished&&!quit&&!dirty)await new Promise(resolve=>{
      let timer;wake=()=>{clearTimeout(timer);wake=null;resolve();};
      timer=setTimeout(wake,Math.min(30000,Math.max(0,deadline-performance.now())));if(dirty)wake();
    });
  }
  if(!finished)throw new Error(quit?"fixture_aborted":"fixture_control_deadline");
}catch(error){
  report.status=quit?"aborted":"failed";report.error=safeError(error);process.exitCode=quit?0:1;
}finally{
  watcher?.close();wake?.();
  step="cleanup";
  try{await stopRunner();report.checks.cleanCliShutdown=true;report.checks.storeOwnerReleased=true;}
  catch(error){clean=false;report.cleanupError=safeError(error);stopTree(runner);}
  stopTree(companionRequest);stopTree(worker);
  const until=performance.now()+10000;
  while((alive(worker)||alive(runner))&&performance.now()<until)await pause(100);
  report.checks.fixtureProcessesStopped=!alive(worker)&&!alive(runner)&&!alive(companionRequest);
  if(!report.checks.fixtureProcessesStopped)clean=false;
  await fs.rm(path.join(home,"secrets.json"),{force:true}).catch(()=>{clean=false;});
  report.finishedAt=new Date().toISOString();report.commandCount=commandCount;
  report.totalMcpCalls=Object.values(report.requests.mcp).reduce((sum,count)=>sum+count,0);
  report.totalDirectCalls=Object.values(report.requests.direct).reduce((sum,count)=>sum+count,0);
  await saveReport();
  if(clean){
    try{await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:200});report.checks.ephemeralFixtureRemoved=true;}
    catch(error){clean=false;report.cleanupError=safeError(error);}
  }
  if(!clean){report.status="failed";report.retainedFixtureDirectory=root;process.exitCode=1;}
  report.checks.cleanFixtureTeardown=clean;await saveReport();
  console.log(JSON.stringify({complete:finished&&clean,status:report.status,reportFile:output,commandCount,totalMcpCalls:report.totalMcpCalls}));
}
