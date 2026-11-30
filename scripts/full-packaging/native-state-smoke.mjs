import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {spawn,execFile} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";
import {redactPresentationText} from "../../agent/full-desktop-broker.mjs";

// Actual native controls over the authenticated product IPC. Synthetic states
// exercise presentation contracts only; this is not evidence of real job faults.
assert.equal(process.platform,"win32","native state smoke requires Windows");
assert.ok(process.argv[2],"Usage: node native-state-smoke.mjs <binary> [--output <report.json>]");
const binary=path.resolve(process.argv[2]);
const args=process.argv.slice(3),outputIndex=args.indexOf("--output");
const reportFile=path.resolve(outputIndex<0?".workspace/p0-verification/native-state-smoke.json":args[outputIndex+1]);
const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-native-state-"));
const ownerEpoch=randomUUID(),driver=fileURLToPath(new URL("./native-state-driver.ps1",import.meta.url));
const ids=["task-common-prefix-one-00000001","task-common-prefix-two-00000002","task-left-identicaltail","task-right-identicaltail"];
const actions=["session.create","session.resume","session.new-attempt","workspace.ensure","job.output","job.cancel"];
const report={kind:"actual-native-render-synthetic-provider",version:1,startedAt:new Date().toISOString(),
  binary:{path:binary,sha256:createHash("sha256").update(await fs.readFile(binary)).digest("hex")},
  scope:"Real native HWND controls and authenticated IPC; snapshots, authority outcomes, job faults and retention gaps below are deterministic fixtures, not actual Core fault injections.",
  checks:{},observations:[],commands:[],limitations:["No screen-reader speech, other OS, production credentials or full process-tree performance claim."]};
let endpoint,child,closed,step="launch",sequence=0,snapshotCount=0,jobState="accepted",exitCode=null,readOnly=false,snapshotError=null,commandError=null;
let historyGap=false,detailPartial=false,indexState="not-assessed",summary="fixture accepted",pendingOutput=null,pendingSnapshot=null,pendingCancel=null,confirmedUnknownCancel=false;
const unavailableIds=new Set();let omitSelectedFromPage=false;
let outputReply={text:"fixture retained output",nextSeq:1,outputAvailable:true,hasMore:false,truncated:false};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deadline=Date.now()+240000;
async function until(predicate,label,timeout=12000){
  const end=Math.min(deadline,Date.now()+timeout);
  while(!predicate()){if(closed)throw Error("GUI exited during "+label);if(Date.now()>end)throw Error(label+" timed out");await delay(50);}
}
function publish(){
  endpoint.publish({type:"job.changed",requestId:"state-"+(++sequence),jobId:"fixture-job",at:new Date().toISOString(),ok:true});
}
function snapshot(context){
  const all=ids.filter(taskSessionId=>!unavailableIds.has(taskSessionId)).map(taskSessionId=>({taskSessionId,title:"Duplicate task",project:"same-project",status:"active"}));
  const sessions=all.filter(session=>!omitSelectedFromPage||session.taskSessionId!==context.input?.selectedId);
  const selected=all.find(session=>session.taskSessionId===context.input?.selectedId);
  const job={jobId:"fixture-job",state:jobState,exitCode,signal:null};
  return {apiVersion:1,ownerEpoch,cursor:context.cursor,scopeId:"native-state-fixture",
    sessions,selectedUnavailable:unavailableIds.has(context.input?.selectedId),detail:selected?{...selected,workspace:null,job,jobs:[job],activity:[],changes:[],evidence:[],
      summary,indexState,historyGap,detailPartial}:null,next:null,partial:false,terminalEnabled:true,
    commands:Object.fromEntries(actions.map(action=>[action,{available:!readOnly,reason:readOnly?"Read-only fixture authority":"Available"}]))};
}
async function drive(name,operations=[],expect={}){
  assert.ok(Date.now()<deadline,"native fixture deadline");
  step=name;
  const plan=path.join(directory,"driver-"+report.observations.length+".json");
  await fs.writeFile(plan,JSON.stringify({pid:child.pid,binary,actions:operations,expect}),{mode:0o600});
  const result=await new Promise((resolve,reject)=>execFile("powershell.exe",["-NoProfile","-NonInteractive","-File",driver,"-PlanPath",plan],
    {encoding:"utf8",windowsHide:true,timeout:20000,maxBuffer:128*1024},(error,stdout,stderr)=>{
      let observed;try{observed=JSON.parse(stdout.trim());}catch{reject(Error("driver result unavailable: "+String(stderr||error?.message||stdout).slice(0,1000)));return;}
      report.observations.push({name,...observed});
      if(error||!observed.ok)reject(Error("native state assertion failed: "+name+" "+JSON.stringify(observed.errors??[])));
      else resolve(observed);
    }));
  report.checks[name]=true;return result;
}
const click=id=>({type:"click",id}),select=index=>({type:"select",id:102,index});
async function state(name,patch,expect){
  for(const [key,value] of Object.entries(patch)){
    if(key==="jobState")jobState=value;else if(key==="exitCode")exitCode=value;else if(key==="summary")summary=value;
    else if(key==="historyGap")historyGap=value;else if(key==="detailPartial")detailPartial=value;
    else if(key==="indexState")indexState=value;else if(key==="readOnly")readOnly=value;
    else if(key==="snapshotError")snapshotError=value;else throw Error("unsupported fixture state");
  }
  publish();return drive(name,[],expect);
}
try{
  endpoint=await createPresentationEndpoint({ownerEpoch,directory,
    snapshot:async context=>{
      snapshotCount++;
      if(snapshotError)throw Error(snapshotError);
      const value=snapshot(context);
      if(pendingSnapshot&&context.input?.selectedId===(pendingSnapshot.selectedId??ids[0])&&!pendingSnapshot.started){
        pendingSnapshot.started=true;pendingSnapshot.captured=value;
        await new Promise(resolve=>{pendingSnapshot.resolve=resolve;});
        if(context.signal.aborted)throw Error("full_snapshot_timeout");
        return value;
      }
      return value;
    },
    command:async({action,input,signal})=>{
      assert.ok(actions.includes(action),"typed fixture command");
      report.commands.push({action,taskSessionId:input?.taskSessionId??null,jobId:input?.jobId??null,afterSeq:input?.afterSeq??null});
      if(commandError)throw Error(commandError);
      if(action==="session.resume")return {acknowledged:true,session:{taskSessionId:input.taskSessionId}};
      if(action==="job.cancel"){
        if(pendingCancel&&!pendingCancel.started){
          pendingCancel.started=true;await new Promise(resolve=>{pendingCancel.resolve=resolve;});
          if(signal.aborted)throw Error("full_outcome_unknown");
          return {stopConfirmed:true,job:{jobId:"fixture-job",state:"outcome-unknown"}};
        }
        if(confirmedUnknownCancel){jobState="outcome-unknown";return {stopConfirmed:true,job:{jobId:"fixture-job",state:"outcome-unknown"}};}
        jobState="cancel-requested";return {stopConfirmed:false};
      }
      if(action==="workspace.ensure")throw Error("full_storage_full");
      if(action==="job.output"){
        if(pendingOutput&&!pendingOutput.started){
          pendingOutput.started=true;
          await new Promise(resolve=>{pendingOutput.resolve=resolve;});
          if(signal.aborted)throw Error("full_outcome_unknown");
          return {text:"OLD_OUTPUT_MARKER",nextSeq:99,outputAvailable:true,truncated:false,hasMore:false};
        }
        return outputReply;
      }
      throw Error("full_presentation_permission_denied");
    }});
  const allowedEnv=new Set(["path","pathext","comspec","systemroot","windir","userprofile","temp","tmp","appdata","localappdata"]);
  const environment=Object.fromEntries(Object.entries(process.env).filter(([name])=>allowedEnv.has(name.toLowerCase())));
  child=spawn(binary,[],{windowsHide:false,stdio:"ignore",env:{...environment,
    RELAY_FULL_PRESENTATION_ENDPOINT:endpoint.bootstrap.endpoint,RELAY_FULL_PRESENTATION_TOKEN:endpoint.bootstrap.token,
    RELAY_FULL_PRESENTATION_EPOCH:ownerEpoch,RELAY_FULL_PRESENTATION_STATE:path.join(directory,"selection.json")}});
  child.on("error",error=>{closed={error:error.code??"spawn-failed"};});
  child.on("exit",(code,signal)=>{closed={code,signal};});
  await until(()=>snapshotCount>0,"first authenticated snapshot");
  await drive("duplicateIdsDistinguishable",[],{rowsCount:4,uniqueRows:true,selectedIndex:-1,detailContains:["Choose a session"],rowContains:["00000001","00000002",ids[2].slice(-8)],disabled:[111,113]});
  publish();
  await drive("unassignedEventDoesNotSelect",[],{selectedIndex:-1,detailContains:["Choose a session"]});
  await drive("acceptedIsNotSuccess",[select(0)],{detailContains:[ids[0],"Accepted · not started"],detailAbsent:["Exited · success"],enabled:[111,131]});
  await drive("explicitResumeIdentity",[click(111)],{detailContains:[ids[0]],statusContains:["Host connected"],enabled:[111]});
  assert.equal(report.commands.at(-1).taskSessionId,ids[0]);
  await state("runningVisible",{jobState:"running",summary:"fixture running"},{detailContains:["Job: Running","fixture running"],enabled:[131]});
  await drive("cancelRequestedIsNotStopped",[click(131)],{detailContains:["Cancellation requested"],detailAbsent:["Cancelled · confirmed","Exited · success"],disabled:[131]});
  await state("failedExitIsNotSuccess",{jobState:"exited",exitCode:7,summary:"fixture failed"},{detailContains:["Exited · failure","fixture failed"],detailAbsent:["Exited · success"],disabled:[131]});
  await state("unknownOutcomeVisible",{jobState:"outcome-unknown",exitCode:null,summary:"fixture unknown"},{detailContains:["Outcome unknown","fixture unknown"],disabled:[131]});
  await state("prepareStoppedUnknown",{jobState:"running",summary:"fixture confirmed stop"},{detailContains:["Job: Running"],enabled:[131]});
  confirmedUnknownCancel=true;pendingSnapshot={started:false};
  await drive("stoppedUnknownAckHonest",[click(131)],{statusContains:["Job stop confirmed; command outcome unknown."],detailAbsent:["Exited · success","Cancelled · confirmed"]});
  await until(()=>pendingSnapshot.started,"confirmed-stop snapshot captured");pendingSnapshot.resolve();
  await drive("stoppedUnknownIsNotSuccess",[],{statusContains:["Host connected"],detailContains:["Outcome unknown"],detailAbsent:["Exited · success","Cancelled · confirmed"],disabled:[131]});
  pendingSnapshot=null;confirmedUnknownCancel=false;
  await state("prepareDelayedCancel",{jobState:"running",summary:"fixture running after old job"},{detailContains:["Job: Running"],enabled:[131]});
  pendingCancel={started:false};
  await drive("startDelayedCancel",[click(131)],{statusContains:["Waiting for the host"],disabled:[131]});
  await until(()=>pendingCancel.started,"delayed cancel captured");
  await drive("switchDuringCancel",[select(1)],{selectedIndex:1,detailContains:[ids[1]]});
  pendingSnapshot={started:false,selectedId:ids[1]};pendingCancel.resolve();
  await drive("oldCancelCannotPaintNewSelection",[],{selectedIndex:1,detailContains:[ids[1]],statusContains:["Refreshing host snapshot"]});
  await until(()=>pendingSnapshot.started,"new-selection snapshot captured");pendingSnapshot.resolve();
  await drive("newSelectionStillRunning",[],{detailContains:[ids[1],"Job: Running"],statusContains:["Host connected"],enabled:[131]});
  pendingCancel=null;pendingSnapshot=null;
  jobState="outcome-unknown";summary="fixture unknown";publish();
  await drive("returnOriginalSession",[select(0)],{detailContains:[ids[0],"Outcome unknown"]});
  historyGap=true;detailPartial=true;indexState="stale";summary="fixture unknown";publish();
  await drive("staleIndexAndHistoryGap",[click(121)],{detailContains:["Index freshness: stale","does not prove a clean worktree","history has a retention gap","bounded projection"]});
  await state("offlineRetainsExplicitStaleData",{snapshotError:"full_unavailable"},{statusContains:["Host unavailable","displayed data is stale"],detailContains:[ids[0]],disabled:[110,111,112,113,131,132]});
  await state("reconnectRestoresControls",{snapshotError:null},{statusContains:["Host connected"],enabled:[110,111,113]});
  await state("readOnlyIsConnected",{readOnly:true},{statusContains:["Host connected","read-only permission"],disabled:[110,111,112,113,131,132],detailContains:[ids[0]]});
  await state("writableAuthorityRestored",{readOnly:false},{statusContains:["Host connected"],enabled:[113]});
  await drive("failedWorkspaceSavePreservesInput",[click(113),{type:"edit",id:150,value:"C:\\fixture\\kept-path"},click(154)],
    {statusContains:["storage full"],visible:[150,154,155],fields:[{id:150,value:"C:\\fixture\\kept-path"}]});
  await drive("failedFormCanBeDismissed",[click(155)],{hidden:[150,154],detailContains:[ids[0]]});
  outputReply={text:"x".repeat(12500)+"\n"+redactPresentationText("access_token=synthetic-private-marker")+"\nRETAINED_END",nextSeq:4,truncated:true,hasMore:true,outputAvailable:true};
  await drive("boundedRedactedOutputAndGap",[click(122)],{detailContains:["access_token=[redacted]","RETAINED_END","retention or display gap"],detailAbsent:["synthetic-private-marker"],statusContains:["More output"],maxDetailUnits:23000});
  outputReply={text:"\nRETENTION_GAP_END",nextSeq:5,truncated:false,hasMore:false,outputAvailable:true};
  await drive("readMoreKeepsPruningGap",[click(132)],{detailContains:["RETENTION_GAP_END","retention or display gap"],statusContains:["Output loaded"],maxDetailUnits:23000});
  outputReply={text:"😀".repeat(13000),nextSeq:6,truncated:true,hasMore:false,outputAvailable:true};
  await drive("unicodeDisplayLimitKeepsGap",[click(132)],{detailContains:["desktop display limit","retention or display gap","history has a retention gap"],maxDetailUnits:23000});
  outputReply={text:"",nextSeq:7,truncated:false,hasMore:false,outputAvailable:false};
  await drive("unavailableOutputHonest",[click(132)],{detailContains:["Output is no longer retained"],maxDetailUnits:23000});
  await drive("prepareDelayedOutput",[click(120)],{detailContains:[ids[0]]});
  pendingOutput={started:false};
  await drive("startDelayedOutput",[click(122)],{statusContains:["Waiting for the host"],disabled:[132]});
  await until(()=>pendingOutput.started,"delayed output captured");
  await drive("switchDuringOutput",[select(1)],{selectedIndex:1,detailContains:[ids[1]],detailAbsent:["OLD_OUTPUT_MARKER","Output is no longer retained"]});
  pendingOutput.resolve();
  await drive("oldOutputCannotPaintNewSelection",[],{detailContains:[ids[1]],detailAbsent:["OLD_OUTPUT_MARKER"],statusContains:["Host connected"],enabled:[111]});
  pendingOutput=null;
  await drive("prepareDelayedSnapshot",[click(120),select(0)],{detailContains:[ids[0],"fixture unknown"],enabled:[111]});
  summary="OLD_SNAPSHOT_MARKER";pendingSnapshot={started:false};
  await drive("startDelayedSnapshot",[click(100)],{statusContains:["Refreshing host snapshot"]});
  await until(()=>pendingSnapshot.started,"delayed snapshot captured");
  await drive("switchDuringSnapshot",[select(1)],{selectedIndex:1,detailContains:[ids[1]],detailAbsent:["OLD_SNAPSHOT_MARKER"]});
  summary="CURRENT_SELECTION_MARKER";pendingSnapshot.resolve();
  await drive("oldSnapshotCannotPaintNewSelection",[],{detailContains:[ids[1],"CURRENT_SELECTION_MARKER"],detailAbsent:["OLD_SNAPSHOT_MARKER"],statusContains:["Host connected"]});
  pendingSnapshot=null;
  commandError="full_presentation_permission_denied";
  await drive("deniedCommandClearsPrivateData",[click(111)],{statusContains:["Access unavailable","displayed data cleared"],rowsCount:0,detailAbsent:[ids[0],ids[1],"CURRENT_SELECTION_MARKER"],disabled:[110,111,113,132]});
  commandError=null;publish();
  await drive("authorizedRefreshAfterDenial",[],{statusContains:["Host connected"],rowsCount:4,detailContains:[ids[1],"CURRENT_SELECTION_MARKER"]});
  await state("deniedSnapshotClearsPrivateData",{snapshotError:"full_presentation_permission_denied"},{statusContains:["Access unavailable","displayed data cleared"],rowsCount:0,detailAbsent:[ids[1],"CURRENT_SELECTION_MARKER"],disabled:[110,111,113,132]});
  await state("finalAuthorizedRefresh",{snapshotError:null},{statusContains:["Host connected"],rowsCount:4,detailContains:[ids[1]],enabled:[111]});

  // Missing from a page is different from a denied current detail lookup.
  omitSelectedFromPage=true;publish();
  await drive("offPageSelectionRemainsValid",[],{rowsCount:3,selectedIndex:-1,detailContains:[ids[1]],enabled:[111]});
  omitSelectedFromPage=false;publish();
  await drive("offPageSelectionReturnsToList",[],{rowsCount:4,selectedIndex:1,detailContains:[ids[1]],enabled:[111]});
  outputReply={text:"DELETE_SESSION_OUTPUT",nextSeq:8,truncated:false,hasMore:false,outputAvailable:true};
  await drive("prepareOutputBeforeDeletion",[click(122)],{detailContains:["DELETE_SESSION_OUTPUT"],enabled:[132]});
  pendingOutput={started:false};
  await drive("startOutputBeforeDeletion",[click(132)],{statusContains:["Waiting for the host"],disabled:[132]});
  await until(()=>pendingOutput.started,"pre-deletion output captured");
  unavailableIds.add(ids[1]);publish();
  await drive("deletionInvalidatesPendingOutput",[],{statusContains:["Host changed; refreshing the current view"],disabled:[132]});
  pendingSnapshot={started:false,selectedId:ids[1]};pendingOutput.resolve();
  await until(()=>pendingSnapshot.started,"post-deletion snapshot captured");
  await drive("oldDeletedOutputCannotRepaint",[],{statusContains:["Host changed; refreshing the current view"],detailAbsent:["OLD_OUTPUT_MARKER"]});
  pendingSnapshot.resolve();
  await drive("deletedSelectionClearsOutput",[],{rowsCount:3,selectedIndex:-1,
    detailContains:["Choose a session"],detailAbsent:[ids[1],"DELETE_SESSION_OUTPUT","OLD_OUTPUT_MARKER"],disabled:[111,112,113,131,132]});
  assert.equal(JSON.parse(await fs.readFile(path.join(directory,"selection.json"),"utf8")).selected,"");
  report.checks.deletedOutputSelectionNotSaved=true;
  pendingOutput=null;pendingSnapshot=null;
  await drive("selectBeforeDeletedSnapshot",[click(120),select(0)],{detailContains:[ids[0]],enabled:[113]});
  await drive("workspaceFormBeforeDeletion",[click(113),{type:"edit",id:150,value:"C:\\fixture\\deleted-session-path"}],
    {visible:[150,154,155],fields:[{id:150,value:"C:\\fixture\\deleted-session-path"}]});
  summary="HELD_DELETED_SNAPSHOT";pendingSnapshot={started:false,selectedId:ids[0]};
  await drive("startSnapshotBeforeDeletion",[click(100)],{statusContains:["Refreshing host snapshot"]});
  await until(()=>pendingSnapshot.started,"pre-deletion snapshot captured");
  unavailableIds.add(ids[0]);publish();
  await drive("deletionInvalidatesPendingSnapshot",[],{statusContains:["Host changed; refreshing the current view"]});
  const oldSnapshotResolve=pendingSnapshot.resolve;
  pendingSnapshot={started:false,selectedId:ids[0]};oldSnapshotResolve();
  await until(()=>pendingSnapshot.started,"current deleted-detail snapshot captured");
  await drive("oldDeletedSnapshotCannotRepaint",[],{statusContains:["Host changed; refreshing the current view"],detailAbsent:["HELD_DELETED_SNAPSHOT"]});
  pendingSnapshot.resolve();
  await drive("deletedSelectionDismissesWorkspaceForm",[],{rowsCount:2,selectedIndex:-1,
    detailContains:["Choose a session"],detailAbsent:[ids[0],"HELD_DELETED_SNAPSHOT"],hidden:[150,154,155],disabled:[111,112,113,131,132]});
  const savedAfterDeletion=JSON.parse(await fs.readFile(path.join(directory,"selection.json"),"utf8"));
  assert.equal(savedAfterDeletion.scope,"native-state-fixture");assert.equal(savedAfterDeletion.selected,"");
  report.checks.deletedSnapshotSelectionNotSaved=true;
  pendingSnapshot=null;
  await drive("deletedSelectionDoesNotReturnOnRefresh",[click(100)],{rowsCount:2,selectedIndex:-1,statusContains:["Host connected"],
    detailContains:["Choose a session"],detailAbsent:[ids[0],ids[1],"HELD_DELETED_SNAPSHOT","OLD_OUTPUT_MARKER"]});
  await drive("normalWindowClose",[{type:"close"}]);
  await until(()=>closed,"normal native exit",10000);
  assert.equal(closed.code,0);report.checks.normalExitZero=true;
  report.ok=true;
}catch(error){
  report.ok=false;report.failure={step,message:String(error.message).slice(0,2000)};process.exitCode=1;
}finally{
  pendingOutput?.resolve?.();pendingSnapshot?.resolve?.();pendingCancel?.resolve?.();
  if(child&&!closed){
    child.kill();
    const cleanupDeadline=Date.now()+5000;
    while(!closed&&Date.now()<cleanupDeadline)await delay(50);
  }
  const cleanupErrors=[];
  try{await endpoint?.close();}catch(error){cleanupErrors.push("endpoint: "+String(error.message));}
  report.guiExit=closed??null;report.authenticatedSnapshots=snapshotCount;
  report.checks.fixtureGuiStopped=Boolean(closed);
  try{await fs.rm(directory,{recursive:true,force:true,maxRetries:2,retryDelay:100});}
  catch(error){cleanupErrors.push("directory: "+String(error.message));}
  if(!closed||cleanupErrors.length){report.ok=false;report.cleanupErrors=cleanupErrors;process.exitCode=1;}
  report.finishedAt=new Date().toISOString();
  await fs.mkdir(path.dirname(reportFile),{recursive:true});
  await fs.writeFile(reportFile,JSON.stringify(report,null,2)+"\n");
  console.log(JSON.stringify({ok:report.ok,checks:Object.keys(report.checks).length,reportFile,binarySha256:report.binary.sha256,failure:report.failure??null}));
}
