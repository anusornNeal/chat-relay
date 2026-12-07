import fs from "node:fs/promises";
import {describeFullMonitorActivity,MAX_MONITOR_ROWS,SESSION_IDLE_MS,SESSION_HIDE_MS} from "./monitor-activity.mjs";
import {createReadStream} from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {pathToFileURL} from "node:url";
import {createHash,randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {FULL_API_VERSION,FullContractError,jobIsSettled} from "../packages/full-contracts/index.mjs";
import {createAuthorizedFullInvocation,parseRemoteFullRequest} from "../packages/full-contracts/remote-session.mjs";

const id=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,keys)=>record(v)&&Object.keys(v).every(k=>keys.includes(k));
const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const text=(v,n=512)=>typeof v==="string"?v.slice(0,n).toWellFormed():"";
import {redactPresentationText} from "./presentation-redaction.mjs";
export {redactPresentationText};
// The authenticated local pipe has a 64 KiB frame ceiling. Keep the existing
// safety margin and fit metadata inside it, not by evicting retained calls.
// Empty fields have the same meaning as absent fields for both GUI readers.
const PRESENTATION_BYTES=56000;
const jsonBytes=value=>Buffer.byteLength(JSON.stringify(value));
const sparseActivity=row=>Object.fromEntries(Object.entries(row).filter(([key,value])=>
  key==="taskSessionId"||key==="ok"||key==="hasDetails"||value!==null&&value!==undefined&&value!==""));
// Fit by encoded JSON bytes, including UTF-8, quotes and escaped backslashes.
// Redaction has already happened; never revisit raw commands or file contents.
function boundedJsonText(value,budget){
  if(jsonBytes(value)<=budget)return value;
  if(budget<jsonBytes("…"))return "";
  const points=Array.from(value);
  let low=0,high=points.length;
  while(low<high){
    const mid=Math.ceil((low+high)/2);
    if(jsonBytes(points.slice(0,mid).join("")+"…")<=budget)low=mid;
    else high=mid-1;
  }
  return points.slice(0,low).join("")+"…";
}
function compactActivity(row,budget){
  if(jsonBytes(row)<=budget)return row;
  // Keep fields used for row identity, grouping, actions, outcomes, timing,
  // change counts and detail availability. Optional labels share leftover bytes.
  const compact={};
  for(const key of ["requestId","action","time","status","ok","hasDetails","hasOutput","durationMs","elapsedMs","exitCode","pollKey","additions","deletions","taskSessionId"]){
    if(Object.hasOwn(row,key))compact[key]=row[key];
  }
  // A session id is redundant in the selected-only view. Poll keys are already
  // owner-scoped. These optional routing fields are last-resort sacrifices,
  // never an activity id or the permission-filtered detail flags.
  if(jsonBytes(compact)>budget)delete compact.taskSessionId;
  if(jsonBytes(compact)>budget)delete compact.pollKey;
  let remaining=budget-jsonBytes(compact);
  const labelKeys=["operation","project","error","detail","query","searchScope"];
  const labelCaps={operation:112,project:76,error:72,detail:128,query:128,searchScope:64};
  for(const key of [...labelKeys,"category","icon","at","type","requestBytes","responseBytes"]){
    const value=row[key];
    if(value===undefined||value===null||value==="")continue;
    const overhead=jsonBytes(key)+2; // comma and colon
    // A single unusually long label must not starve the other visible fields.
    const next=typeof value==="string"?boundedJsonText(value,Math.min(remaining-overhead,labelCaps[key]??Infinity)):value;
    if(next===""||jsonBytes(next)+overhead>remaining)continue;
    compact[key]=next;
    remaining-=jsonBytes(next)+overhead;
  }
  return compact;
}
function fitActivityFrame(view,holder){
  if(!holder?.activity?.length||jsonBytes(view)<=PRESENTATION_BYTES)return;
  holder.activity=holder.activity.map(sparseActivity);
  if(jsonBytes(view)<=PRESENTATION_BYTES)return;
  view.activityCompacted=true;
  const rows=holder.activity;
  holder.activity=[];
  const budget=PRESENTATION_BYTES-jsonBytes(view)-Math.max(0,rows.length-1);
  // Short rows use only their actual bytes. Distribute remaining space fairly
  // among long rows, irrespective of their chronological position.
  const sizes=rows.map(jsonBytes).sort((a,b)=>a-b);
  let remaining=budget,count=sizes.length;
  for(const size of sizes){
    if(size>Math.floor(remaining/count))break;
    remaining-=size;count--;
  }
  const perRow=count?Math.max(0,Math.floor(remaining/count)):0;
  holder.activity=rows.map(row=>compactActivity(row,perRow));
}

const recordedJobPrefix="recorded-";
const recordedChange=/^recorded:(monitor-[0-9]+):([0-9]|1[0-9])$/;
const jobView=job=>job?{jobId:job.jobId,state:job.state,exitCode:job.exitCode??null,signal:job.signal??null}:null;
const safeSession=s=>({taskSessionId:s.taskSessionId,title:redactPresentationText(s.title,200),project:redactPresentationText(s.projectKey,200),status:s.status,revision:s.revision,
  createdAt:text(s.createdAt,40),updatedAt:text(s.updatedAt,40),activity:[],changes:[]});

/** Account-bound local monitor. Owned output/Git display reads and confirmed local Quit only. */
export function createDesktopService({principal,dispatch,allowTerminal=false,authorizePrincipal,monitorSnapshot=()=>null,monitorDetails,localMonitor=false,requestQuit,readChanges}){
  require(principal&&id(principal.accountId)&&id(principal.agentId)&&Array.isArray(principal.scopes)&&principal.scopes.includes("read")&&typeof dispatch==="function","full_invalid_presentation_configuration");
  principal={accountId:principal.accountId,agentId:principal.agentId,scopes:[...principal.scopes]};
  const activities=new Map(),lastObservedJobs=new Map();
  let currentScopes=[...principal.scopes],authorizedAt=-Infinity,authorityVersion=0;
  async function refreshAuthority(force,signal){
    require(!signal?.aborted,"full_cancelled_before_start");
    if(typeof authorizePrincipal!=="function")return;
    if(!force&&performance.now()-authorizedAt<5000)return;
    // Re-check current grants through Core/runner without giving GUI any token.
    // The initial scope remains an upper bound, including after grant changes.
    const expected=++authorityVersion;
    currentScopes=[];authorizedAt=-Infinity;
    const live=await authorizePrincipal({signal});
    require(!signal?.aborted,"full_cancelled_before_start");
    require(expected===authorityVersion,"full_presentation_permission_denied");
    require(live?.accountId===principal.accountId&&live.agentId===principal.agentId&&Array.isArray(live.scopes),"full_presentation_permission_denied");
    currentScopes=principal.scopes.filter(scope=>live.scopes.includes(scope));
    require(currentScopes.includes("read"),"full_presentation_permission_denied");
    authorizedAt=performance.now();
  }
  // The private, owner-epoch-bound presentation pipe already authenticates the local GUI.
  // Read-only local monitoring uses only its original account/agent grants; never request cloud authorization per view.
  const localScopes=principal.scopes;
  const viewScopes=()=>localMonitor?localScopes:currentScopes;
  const permitted=(operation,input,local=false)=>{
    const parsed=parseRemoteFullRequest({operation,input});
    require(parsed.requiredScopes.every(scope=>(local&&localMonitor?localScopes:currentScopes).includes(scope))&&(!parsed.requiredScopes.includes("terminal")||allowTerminal),"full_presentation_permission_denied");
    return createAuthorizedFullInvocation({operation:parsed.operation,input:parsed.input},{accountId:principal.accountId,agentId:principal.agentId});
  };
  async function call(operation,input,signal,local=false){
    require(!signal?.aborted,"full_cancelled_before_start");
    const result=await dispatch(permitted(operation,input,local));
    require(result?.ok===true,result?.error??"full_presentation_failed");
    return result.result;
  }
  const localTerminal=localMonitor&&allowTerminal&&localScopes.includes("terminal")&&typeof monitorDetails==="function";
  const localChanges=localMonitor&&typeof monitorDetails==="function";
  function commandAvailability(){
    const terminal=localTerminal||allowTerminal&&currentScopes.includes("terminal");
    return {
      "job.output":{available:terminal,reason:terminal?null:"Local terminal permission unavailable"},
      "changes.list":{available:viewScopes().includes("read")&&(localChanges||typeof readChanges==="function"),reason:localChanges||typeof readChanges==="function"?null:"Changes are unavailable in this runtime"},
      "changes.diff":{available:viewScopes().includes("read")&&(localChanges||typeof readChanges==="function"),reason:localChanges||typeof readChanges==="function"?null:"Changes are unavailable in this runtime"},
      ...(typeof monitorDetails==="function"?{"activity.detail":{available:viewScopes().includes("read")},"activity.diff":{available:viewScopes().includes("read")}}:{}),
      "agent.quit":{available:typeof requestQuit==="function",reason:typeof requestQuit==="function"?null:"Local agent lifecycle unavailable"}
    };
  }
  const scopeId=createHash("sha256").update(JSON.stringify([principal.accountId,principal.agentId])).digest("hex").slice(0,32);
  function completed(parsed,result){
    if(parsed?.principal?.accountId!==principal.accountId||parsed.principal.agentId!==principal.agentId)return false;
    // Core already records explicit Full operations in its bounded activity ring.
    if(localMonitor)return false;
    // Reads performed to render the GUI must never invalidate that same GUI;
    // otherwise each refresh would create a self-sustaining request loop.
    if(["full.session.list","full.session.snapshot","full.session.export","full.session.delete","full.job.read"].includes(parsed.operation))return false;
    const taskSessionId=parsed.input?.taskSessionId??result?.result?.session?.taskSessionId;
    if(!id(taskSessionId))return true;
    const previous=activities.get(taskSessionId)??[];
    const at=new Date();
    previous.push({requestId:randomUUID(),at:at.toISOString(),time:at.toLocaleTimeString("en-GB",{hour12:false}),type:"tool.completed",action:parsed.operation,operation:redactPresentationText(describeFullMonitorActivity(parsed.operation,parsed.input),128),category:"Full",ok:result?.ok===true});
    if(previous.length>32)previous.shift();
    activities.delete(taskSessionId);activities.set(taskSessionId,previous);
    while(activities.size>32)activities.delete(activities.keys().next().value);
    return true;
  }
  function forgetSession(owner){
    if(owner?.accountId!==principal.accountId||owner.agentId!==principal.agentId||!id(owner.taskSessionId))return false;
    activities.delete(owner.taskSessionId);lastObservedJobs.delete(owner.taskSessionId);return true;
  }
  function recordedRows(taskSessionId,raw=monitorSnapshot()){
    return (Array.isArray(raw?.activity)?raw.activity:[]).filter(row=>row.taskSessionId===taskSessionId&&/^monitor-[0-9]+$/.test(row.requestId)).slice(-MAX_MONITOR_ROWS).reverse();
  }
  function recordedFiles(taskSessionId){
    const files=[];let truncated=false,used=0;
    for(const row of recordedRows(taskSessionId)){
      if(!row.hasDetails||!["fs.edit","fs.editMany","fs.write","fs.delete","full.workspace.edit"].includes(row.action))continue;
      const detail=monitorDetails(row.requestId);
      if(detail?.omitted)truncated=true;
      for(const file of detail?.files??[]){
        if(file.outcome!=="completed"||file.kind==="read")continue;
        const entry={path:"recorded:"+row.requestId+":"+file.fileId,displayPath:file.path,status:file.kind,kind:file.kind,sourceTime:row.time,additions:file.additions,deletions:file.deletions,diffAvailable:file.diffAvailable===true};
        const size=Buffer.byteLength(JSON.stringify(entry))+1;
        if(files.length>=100||used+size>40000)return {taskSessionId,state:"ready",source:"recorded",files,truncated:true};
        used+=size;files.push(entry);
      }
    }
    return {taskSessionId,state:"ready",source:"recorded",files,truncated};
  }
  function recordedDiff(taskSessionId,relativePath){
    const match=relativePath.match(recordedChange);
    const row=match&&recordedRows(taskSessionId).find(row=>row.requestId===match[1]&&row.hasDetails);
    const file=row&&monitorDetails(match[1])?.files?.find(file=>file.fileId===match[2]&&file.outcome==="completed"&&file.kind!=="read");
    if(!file)return {taskSessionId,relativePath,state:"unavailable",reason:"Recorded change unavailable"};
    const diff=monitorDetails(match[1],match[2]);
    return {taskSessionId,relativePath,state:diff?.state??"unavailable",reason:diff?.reason,text:diff?.text??"",truncated:diff?.truncated===true};
  }
  const redactedMonitorRows=new Map();
  function projectMonitorRow(row){
    const key=id(row.requestId)?row.requestId:"";
    const sig=key?[row.status,row.ok,row.durationMs,row.error,row.operation,row.project,row.detail,row.query,row.searchScope,row.hasDetails,row.hasOutput,row.exitCode,row.additions,row.deletions,row.taskSessionId].join("\u0000"):"";
    const cached=key?redactedMonitorRows.get(key):null;
    if(cached&&cached.sig===sig){
      const elapsedMs=Number.isFinite(row.elapsedMs)?Math.max(0,row.elapsedMs):null;
      return cached.projected.elapsedMs===elapsedMs?cached.projected:{...cached.projected,elapsedMs};
    }
    const projected={
      requestId:key,taskSessionId:id(row.taskSessionId)?row.taskSessionId:null,hasDetails:row.hasDetails===true,at:text(row.at,40),time:text(row.time,16),type:text(row.type,32),action:text(row.action,100),
      category:text(row.category,32),icon:text(row.icon,8),operation:redactPresentationText(row.operation,128),
      project:redactPresentationText(row.project,64),status:text(row.status,16),ok:typeof row.ok==="boolean"?row.ok:null,
      durationMs:Number.isFinite(row.durationMs)?Math.max(0,row.durationMs):null,elapsedMs:Number.isFinite(row.elapsedMs)?Math.max(0,row.elapsedMs):null,
      requestBytes:Number.isSafeInteger(row.requestBytes)&&row.requestBytes>=0?row.requestBytes:null,responseBytes:Number.isSafeInteger(row.responseBytes)&&row.responseBytes>=0?row.responseBytes:null,
      error:text(row.error,96),detail:redactPresentationText(row.detail,160),query:redactPresentationText(row.query,180),searchScope:redactPresentationText(row.searchScope,180),
      ...(localTerminal&&row.hasOutput===true?{hasOutput:true}:{}),
      ...(Number.isSafeInteger(row.exitCode)?{exitCode:row.exitCode}:{}),
      ...(typeof row.pollKey==="string"&&/^[a-f0-9]{24}$/.test(row.pollKey)?{pollKey:row.pollKey}:{}),
      ...(Number.isSafeInteger(row.additions)&&row.additions>=0&&Number.isSafeInteger(row.deletions)&&row.deletions>=0?{additions:row.additions,deletions:row.deletions}:{})
    };
    if(key){
      redactedMonitorRows.set(key,{sig,projected});
      if(redactedMonitorRows.size>MAX_MONITOR_ROWS*2){
        redactedMonitorRows.delete(redactedMonitorRows.keys().next().value);
      }
    }
    return projected;
  }
  async function snapshot({consumerId,cursor,input={},signal}){
    require(exact(input,["selectedId","after"])&&(input.selectedId===undefined||input.selectedId===null||id(input.selectedId))&&(input.after===undefined||input.after===""||id(input.after)),"full_invalid_presentation_input");
    const rawMonitor=monitorSnapshot();
    const {sessionPresence,...publicMonitor}=rawMonitor??{};
    // Local labels are bounded and redacted before crossing the presentation
    // boundary. On authority loss, retain counters but not task/project labels.
    const monitor=rawMonitor?{...publicMonitor,activity:(Array.isArray(rawMonitor.activity)?rawMonitor.activity:[]).slice(-MAX_MONITOR_ROWS).map(projectMonitorRow)}:null;
    try{require(!signal?.aborted,"full_cancelled_before_start");if(!localMonitor)await refreshAuthority(false,signal);}
    catch(error){
      // The local pipe remains authenticated while the cloud is offline.
      // Never return account/task data without fresh or cached current grants.
      if(!monitor||signal?.aborted||!["full_presentation_permission_denied","full_desktop_authorization_unavailable"].includes(error?.code))throw error;
      return {apiVersion:FULL_API_VERSION,ownerEpoch:cursor.producerEpoch,scopeId,cursor,
        sessions:[],detail:null,selectedUnavailable:false,next:null,partial:false,
        sessionAccess:"unavailable",monitor:{...monitor,activity:[]},commands:{"job.output":{available:false,reason:"Session access unavailable"},"changes.list":{available:false,reason:"Session access unavailable"},"changes.diff":{available:false,reason:"Session access unavailable"},"agent.quit":commandAvailability()["agent.quit"]},terminalEnabled:false};
    }
    const commands=commandAvailability(),terminal=commands["job.output"].available;
    // Normal GUI refresh never loads or projects the durable session store.
    // Existing task records remain available through the explicit Full API.
    if(localMonitor){
      const view={apiVersion:FULL_API_VERSION,ownerEpoch:cursor.producerEpoch,scopeId,cursor,sessions:[],detail:null,selectedUnavailable:!!input.selectedId,next:null,partial:false,commands,monitor,monitorOnly:true,sessionAccess:"available",terminalEnabled:terminal,activityRetention:"Last 100 local activity rows; details expire after 15 minutes"};
      fitActivityFrame(view,monitor);
      // Defensive fallback for an unexpected oversized provider projection.
      // Normal bounded monitor rows fit without dropping their identities.
      while(jsonBytes(view)>PRESENTATION_BYTES&&monitor?.activity?.length){monitor.activity.shift();view.partial=true;}
      require(jsonBytes(view)<=PRESENTATION_BYTES,"full_response_too_large");
      return view;
    }
    const liveById=new Map();
    if(Array.isArray(sessionPresence)){
      for(const entry of sessionPresence.slice(0,127))if(id(entry.taskSessionId)&&Number.isFinite(entry.ageMs))liveById.set(entry.taskSessionId,entry);
    }else{
      // Compatibility with older monitor providers and presentation fixtures.
      const current=Date.now();
      for(const row of monitor?.activity??[]){
        if(!id(row.taskSessionId))continue;
        const previous=liveById.get(row.taskSessionId),at=Date.parse(row.at)+(row.durationMs??0);
        liveById.set(row.taskSessionId,{ageMs:Number.isFinite(at)?Math.max(0,current-at):0,time:row.time,project:row.project||previous?.project,working:previous?.working||row.status==="running",failed:row.ok===false});
      }
    }
    const visibleIds=[...liveById].filter(([,entry])=>entry.working||entry.ageMs<SESSION_HIDE_MS).map(([key])=>key);
    if(input.selectedId&&!visibleIds.includes(input.selectedId))visibleIds.push(input.selectedId);
    const listed=await call("full.session.list",{after:input.after??"",limit:32,...(localMonitor?{monitorSessionIds:visibleIds.slice(0,128)}:{})},signal,true);
    function withPresence(source){
      const session=safeSession(source),entry=liveById.get(session.taskSessionId);
      if(!session.project&&entry?.project)session.project=redactPresentationText(entry.project,64);
      session.lastActivityTime=text(entry?.time,16);
      const age=entry?.ageMs??Infinity;
      session.liveStatus=entry?.working?"working":age<SESSION_IDLE_MS?(entry.failed?"issue":"active"):entry?"idle":"unobserved";
      if(!entry?.working&&age<SESSION_IDLE_MS)session.activeForMs=Math.max(1,Math.ceil(SESSION_IDLE_MS-age));
      if(source.automatic===true&&!entry?.working)session.visibleForMs=Math.max(0,Math.ceil(SESSION_HIDE_MS-age));
      return session;
    }
    const sessions=listed.items.map(withPresence).filter(session=>session.visibleForMs!==0||session.taskSessionId===input.selectedId);
    let detail=null,selectedUnavailable=false;
    if(input.selectedId){
      let source;
      try{source=await call("full.session.snapshot",{taskSessionId:input.selectedId,consumerId},signal,true);}
      catch(error){
        // A saved selection may have been explicitly deleted since the list
        // read. Clear its view without exposing whether another owner has it.
        if(error?.code!=="full_unauthorized")throw error;
        selectedUnavailable=true;
        const index=sessions.findIndex(session=>session.taskSessionId===input.selectedId);
        if(index>=0)sessions.splice(index,1);
      }
      if(source){
      const facts=source.session.facts??{},rawJobs=source.jobs??[],jobs=rawJobs.map(jobView);
      const observed=recordedRows(input.selectedId,rawMonitor);
      const recordedJobs=localTerminal?observed.filter(row=>row.hasOutput===true).slice(0,24).map(row=>({jobId:recordedJobPrefix+row.requestId,state:"recorded",label:redactPresentationText(row.operation,100),time:text(row.time,16),exitCode:Number.isSafeInteger(row.exitCode)?row.exitCode:null})):[];
      const evidenceIds=new Set();
      const recordedEvidence=observed.filter(row=>{if(!Number.isSafeInteger(row.exitCode))return false;const key=row.pollKey||row.requestId;if(evidenceIds.has(key))return false;evidenceIds.add(key);return true;}).slice(0,16).map(row=>({evidenceId:"exit-"+row.requestId,checkId:redactPresentationText(row.operation,128),kind:"Command exit",outcome:row.exitCode===0?"completed":"failed",exitCode:row.exitCode,observedAt:text(row.at,40)}));
      // Prefer unresolved work, otherwise retain the last job observed in
      // this monitor. UUID sorting is not a reliable chronological order.
      const currentJob=rawJobs.find(j=>!jobIsSettled(j))??rawJobs.find(j=>j.jobId===lastObservedJobs.get(input.selectedId))??rawJobs[0];
      lastObservedJobs.delete(input.selectedId);
      if(currentJob)lastObservedJobs.set(input.selectedId,currentJob.jobId);
      while(lastObservedJobs.size>32)lastObservedJobs.delete(lastObservedJobs.keys().next().value);
      detail={...withPresence(source.session),workspace:source.workspace?{workspaceId:source.workspace.workspaceId,kind:source.workspace.workspaceKind,mode:source.workspace.mode,state:source.workspace.state,label:redactPresentationText(source.workspace.branch,200)}:null,
        job:jobView(currentJob)??recordedJobs[0]??null,jobs:[...jobs,...recordedJobs].slice(0,24),
        activity:(monitor?.activity?.some(row=>row.taskSessionId===input.selectedId)?monitor.activity.filter(row=>row.taskSessionId===input.selectedId):(activities.get(input.selectedId)??[])).slice(-MAX_MONITOR_ROWS),
        changes:(facts.changedFiles??[]).slice(0,100).map(p=>redactPresentationText(p,512)),
        evidence:[...(facts.evidence??[]).slice(-16).map(e=>({evidenceId:e.evidenceId,checkId:e.checkId,kind:e.kind,outcome:e.outcome,observedAt:e.observedAt})),...recordedEvidence].slice(0,16),
        blockers:(facts.blockers??[]).slice(0,8).map(p=>redactPresentationText(p,512)),
        summary:redactPresentationText(facts.summary,1000),indexState:"not-assessed",
        detailPartial:source.historyOmitted>0||source.jobSummary?.omitted>0||source.claimSummary?.omitted>0||(facts.changedFiles?.length??0)>100||(facts.evidence?.length??0)>16,
        historyGap:source.gap===true};
      }
    }
    // A selected legacy session already owns its activity list. Do not send
    // the global list again; the Overview fetches its own snapshot on selection.
    if(detail&&monitor)monitor.activity=[];
    const view={apiVersion:FULL_API_VERSION,ownerEpoch:cursor.producerEpoch,scopeId,cursor,sessions,detail,selectedUnavailable,next:listed.next,partial:!!listed.next,commands,monitor,sessionAccess:"available",terminalEnabled:terminal,activityRetention:"Last 100 live monitor rows across sessions; older activity may be unavailable"};
    // Bound encoded UTF-8, including long Thai titles and escaped text. Keep
    // durable identity/state, then trim optional detail with a visible gap.
    const bytes=()=>jsonBytes(view);
    for(const key of ["changes","evidence","blockers"]){
      while(bytes()>PRESENTATION_BYTES&&detail?.[key]?.length){detail[key].pop();detail.detailPartial=true;}
    }
    while(bytes()>PRESENTATION_BYTES&&sessions.length>1){sessions.pop();view.next=sessions.at(-1).taskSessionId;view.partial=true;}
    fitActivityFrame(view,detail??monitor);
    while(bytes()>PRESENTATION_BYTES&&detail?.activity?.length){detail.activity.shift();detail.detailPartial=true;}
    while(bytes()>PRESENTATION_BYTES&&monitor?.activity?.length){monitor.activity.shift();view.partial=true;}
    require(bytes()<=PRESENTATION_BYTES,"full_response_too_large");
    return view;
  }
  async function command({action,input,signal}){
    require(Object.hasOwn(commandAvailability(),action)&&record(input),"full_invalid_presentation_input");
    if(action==="agent.quit"){
      require(exact(input,["confirmed"])&&input.confirmed===true&&typeof requestQuit==="function"&&!signal?.aborted,"full_invalid_presentation_input");
      // The private local presentation endpoint is authenticated. Quit is local lifecycle control, not remote task authority.
      requestQuit();return {acknowledged:true};
    }
    const recordedOutput=action==="job.output"&&typeof input.jobId==="string"&&input.jobId.startsWith(recordedJobPrefix);
    // Captures are intentionally local; live workspace reads need current grants.
    const recordedChanges=action==="changes.diff"&&typeof input.relativePath==="string"&&input.relativePath.startsWith("recorded:");
    // Reserved capture identifiers must never reach a live workspace provider.
    if(recordedChanges)require(localChanges,"full_presentation_permission_denied");
    const localRead=localMonitor&&(["activity.detail","activity.diff"].includes(action)||recordedOutput||recordedChanges||
      action==="changes.list"&&typeof readChanges!=="function");
    require(!signal?.aborted,"full_cancelled_before_start");
    if(!localRead)await refreshAuthority(true,signal);
    const commands=commandAvailability();
    require(Object.hasOwn(commands,action)&&commands[action].available,"full_presentation_permission_denied");
    if(action==="activity.detail"||action==="activity.diff"){
      require(exact(input,action==="activity.detail"?["activityId"]:["activityId","fileId"])&&id(input.activityId)&&(action==="activity.detail"||typeof input.fileId==="string"&&/^(?:[0-9]|1[0-9])$/.test(input.fileId)),"full_invalid_presentation_input");
      require(!signal?.aborted,"full_cancelled_before_start");
      require(typeof monitorDetails==="function","full_invalid_presentation_input");
      const value=monitorDetails(input.activityId,input.fileId);
      require(value?.activityId===input.activityId&&Buffer.byteLength(JSON.stringify(value))<=48000,"full_invalid_presentation_result");
      // Only owner-scoped, redacted captured output is eligible for the local monitor.
      const {terminal:privateOutput,...view}=value;
      if(action==="activity.detail"&&localTerminal&&privateOutput)return {...view,available:true,terminal:privateOutput};
      return view;
    }
    if(action==="changes.list"||action==="changes.diff"){
      require(exact(input,action==="changes.list"?["taskSessionId"]:["taskSessionId","relativePath"])&&id(input.taskSessionId)&&
        (action==="changes.list"||typeof input.relativePath==="string"),"full_invalid_presentation_input");
      const expectedAuthority=authorityVersion;
      try{
        const invocation=permitted("full.session.snapshot",{taskSessionId:input.taskSessionId,consumerId:"presentation-changes"},localRead);
        // A recorded identifier is never interpreted as a filesystem path.
        if(localChanges&&action==="changes.diff"&&input.relativePath.startsWith("recorded:"))return recordedDiff(input.taskSessionId,input.relativePath);
        const result=typeof readChanges==="function"?await readChanges(invocation,input,signal,redactPresentationText):{taskSessionId:input.taskSessionId,state:"unavailable",reason:"This session has no ready Git workspace."};
        if(localChanges&&action==="changes.list"&&result?.taskSessionId===input.taskSessionId&&result?.state==="unavailable"&&result.reason==="This session has no ready Git workspace."){
          require(!signal?.aborted,"full_cancelled_before_start");
          return recordedFiles(input.taskSessionId);
        }
        require(!signal?.aborted,"full_cancelled_before_start");
        require(localRead?localScopes.includes("read"):expectedAuthority===authorityVersion&&currentScopes.includes("read"),"full_presentation_permission_denied");
        require(result?.taskSessionId===input.taskSessionId&&Buffer.byteLength(JSON.stringify(result))<=48000,"full_invalid_presentation_result");
        return result;
      }catch(error){
        if(error?.code==="full_unauthorized")throw new FullContractError("full_presentation_permission_denied");
        throw error;
      }
    }
    require(action==="job.output"&&exact(input,["taskSessionId","jobId","afterSeq"]),"full_invalid_presentation_input");
    if(recordedOutput){
      require(localTerminal&&id(input.taskSessionId)&&/^recorded-monitor-[0-9]+$/.test(input.jobId)&&(input.afterSeq===undefined||Number.isSafeInteger(input.afterSeq)&&input.afterSeq>=0),"full_invalid_presentation_input");
      const activityId=input.jobId.slice(recordedJobPrefix.length),row=recordedRows(input.taskSessionId).find(row=>row.requestId===activityId&&row.hasOutput===true);
      const output=row&&monitorDetails(activityId)?.terminal;
      if(!output)return {outputAvailable:false,text:"",nextSeq:0,hasMore:false};
      return {outputAvailable:true,text:(input.afterSeq??0)>0?"":output.text,nextSeq:1,hasMore:false,truncated:output.partial,source:"recorded"};
    }
    const result=await call("full.job.read",input,signal);
    // Chunks are joined before redaction so common credentials split across
    // adjacent chunks are still recognized. Never retain output in the broker.
    const raw=(result.chunks??[]).map(c=>c.text??"").join("");
    return {job:jobView(result.job),text:redactPresentationText(raw),nextSeq:result.nextSeq??0,hasMore:result.hasMore===true,truncated:result.truncated===true||raw.length>12000,outputAvailable:result.outputAvailable===true,redaction:"best-effort"};
  }
  return Object.freeze({snapshot,command,completed,forgetSession,scopeId,authorize:({signal}={})=>refreshAuthority(true,signal),get commands(){return commandAvailability();}});
}

export async function createFullDesktopBroker({host,artifact,sessionDirectory,principal,dispatch,allowTerminal=false,authorizePrincipal,monitorSnapshot,monitorDetails,requestQuit,readChanges}){
  require(host?.available&&artifact&&typeof artifact.executablePath==="string"&&path.isAbsolute(sessionDirectory),"full_invalid_presentation_configuration");
  const root=path.resolve(path.dirname(artifact.executablePath),"../../../..");
  const binary=path.join(root,"gui",process.platform==="win32"?"chat-relay-full-desktop.exe":"chat-relay-full-desktop");
  const initialStat=await fs.lstat(binary);
  require(initialStat.isFile()&&!initialStat.isSymbolicLink(),"full_invalid_gui_artifact");
  async function binaryDigest(signal){
    const stat=await fs.lstat(binary);
    require(stat.isFile()&&!stat.isSymbolicLink()&&stat.size===initialStat.size&&
      path.relative(root,await fs.realpath(binary))===path.relative(root,binary),"full_invalid_gui_artifact");
    const digest=createHash("sha256");let bytes=0;
    for await(const chunk of createReadStream(binary,{highWaterMark:65536,signal})){
      bytes+=chunk.length;require(bytes<=initialStat.size,"full_invalid_gui_artifact");digest.update(chunk);
    }
    require(bytes===initialStat.size,"full_invalid_gui_artifact");
    return digest.digest("hex");
  }
  // This initial binary came from the verified cache. A later explicit reopen
  // must not execute replacement bytes without going through that loader.
  const initialDigest=await binaryDigest();
  const {createPresentationEndpoint}=await import(pathToFileURL(path.join(root,"packages/full-runtime/src/host/presentation.mjs")).href);
  require(typeof authorizePrincipal==="function","full_presentation_permission_denied");
  const service=createDesktopService({principal,dispatch,allowTerminal,authorizePrincipal,monitorSnapshot,monitorDetails,localMonitor:typeof monitorDetails==="function",requestQuit,readChanges});
  const boundAccountId=principal.accountId;
  const presentation=await createPresentationEndpoint({ownerEpoch:host.ownerEpoch,directory:path.join(sessionDirectory,"presentation"),snapshot:service.snapshot,command:service.command});
  let child,closed=false,exitResult=null,state="closed",opening=null,openController=null,closing=null;
  const alive=value=>value&&value.exitCode===null&&value.signalCode===null;
  const stop=value=>{if(alive(value)&&!value.killed)value.kill();};
  const environmentKeys=new Set(["path","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all","display","wayland_display","xdg_runtime_dir","dbus_session_bus_address"]);
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>environmentKeys.has(key.toLowerCase())));
  const {endpoint,token}=presentation.bootstrap;
  async function open({accountId,initial=false}={}){
    require(accountId===boundAccountId,"full_presentation_permission_denied");
    require(!closed&&host.available,"full_unavailable");
    if(opening)return opening;
    const controller=new AbortController(),signal=controller.signal;
    openController=controller;
    let launched=null,timer,onAbort;
    const check=()=>{if(signal.aborted)throw signal.reason;require(!closed&&host.available,"full_unavailable");};
    const execute=async()=>{
      await service.authorize({signal});check();
      if(alive(child)){presentation.publish({type:"activity.progress",requestId:randomUUID(),at:new Date().toISOString(),action:"presentation.open"});return {alreadyOpen:true};}
      require(await binaryDigest(signal)===initialDigest,"full_invalid_gui_artifact");check();
      state="starting";exitResult=null;
      try{launched=spawn(binary,[],{windowsHide:false,stdio:"ignore",env:{...environment,...(initial&&process.env.CHAT_RELAY_START_IN_TRAY==="1"?{RELAY_FULL_PRESENTATION_START_IN_TRAY:"1"}:{}),RELAY_FULL_PRESENTATION_ENDPOINT:endpoint,RELAY_FULL_PRESENTATION_TOKEN:token,RELAY_FULL_PRESENTATION_EPOCH:host.ownerEpoch,RELAY_FULL_PRESENTATION_STATE:path.join(sessionDirectory,"gui-selection.json"),WEBVIEW2_USER_DATA_FOLDER:path.join(sessionDirectory,"webview")}});}
      catch{state="unavailable";throw new FullContractError("full_gui_launch_failed");}
      const current=launched;child=current;
      current.once("exit",(code,signal)=>{if(child===current){state="closed";exitResult={code,signal};}});
      current.on("error",()=>{if(!closed&&child===current)state="unavailable";});
      await new Promise((resolve,reject)=>{
        const done=()=>{current.removeListener("spawn",spawned);current.removeListener("error",failed);};
        const spawned=()=>{done();resolve();};
        const failed=()=>{done();reject(new FullContractError("full_gui_launch_failed"));};
        current.once("spawn",spawned);current.once("error",failed);
      });
      check();require(alive(current),"full_gui_launch_failed");state="running";
      return {alreadyOpen:false};
    };
    const cancelled=new Promise((_,reject)=>{
      onAbort=()=>{stop(launched);reject(signal.reason);};
      signal.addEventListener("abort",onAbort,{once:true});
      timer=setTimeout(()=>controller.abort(new FullContractError("full_gui_open_timeout")),9000);
    });
    const pending=Promise.race([execute(),cancelled]);opening=pending;
    try{return await pending;}
    catch(error){stop(launched);throw error;}
    finally{
      clearTimeout(timer);signal.removeEventListener("abort",onAbort);
      if(opening===pending){opening=null;openController=null;}
    }
  }
  function invalidate(event={}){
    if(closed||event.accountId&&event.accountId!==boundAccountId)return;
    presentation.publish({type:event.jobId?"job.changed":"activity.progress",requestId:randomUUID(),at:new Date().toISOString(),...(id(event.taskSessionId)?{taskSessionId:event.taskSessionId}:{}),...(id(event.jobId)?{jobId:event.jobId}:{})});
  }
  function close(){
    if(closing)return closing;
    closed=true;openController?.abort(new FullContractError("full_unavailable"));
    closing=(async()=>{
      await presentation.close();
      // Only this exact GUI child is stopped. Core, the host and jobs retain
      // their owners; closing a window never invokes this teardown path.
      const current=child;
      if(alive(current)){
        stop(current);
        await new Promise(resolve=>{
          let timer;
          const done=()=>{clearTimeout(timer);current.removeListener("exit",done);resolve();};
          current.once("exit",done);timer=setTimeout(done,2000);timer.unref();
          if(!alive(current))done();
        });
      }
      state="closed";
    })();
    return closing;
  }
  try{await open({accountId:boundAccountId,initial:true});}
  catch(error){await close();throw error;}
  return Object.freeze({
    get status(){return {state,pid:child?.pid??null,exit:exitResult,scopeId:service.scopeId};},
    completed(parsed,result){if(service.completed(parsed,result))invalidate({taskSessionId:parsed.input?.taskSessionId});},
    forgetSession(owner){if(service.forgetSession(owner))invalidate(owner);},
    invalidate,open,close
  });
}
