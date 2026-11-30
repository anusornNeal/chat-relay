import { FULL_API_VERSION, FULL_LIMITS, jobSucceeded } from "../../../packages/full-contracts/index.mjs";

// UI-local projection only. Host authorization always precedes display.
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id=v=>typeof v==="string"&&ID.test(v);
const str=(v,n=512)=>typeof v==="string"?v.slice(0,n):"";
const list=(v,n)=>Array.isArray(v)?v.slice(0,n):[];
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const jobStates=new Set(["accepted","running","cancel-requested","exited","cancelled","outcome-unknown"]);
const modes=new Set(["isolated","shared","main","none"]);
const statusSet=new Set(["active","pending","running","blocked","ready-for-review","completed","failed","cancelled","outcome-unknown"]);
const validCursor=v=>v&&id(v.consumerId)&&id(v.producerEpoch)&&Number.isSafeInteger(v.sequence)&&v.sequence>=0;
const ACTIONS=["job.output","changes.list","changes.diff","agent.quit"];
export const LIMITS=Object.freeze({sessions:100,activity:100,changes:100,outputChars:12000,diffChars:12000});
export function jobLabel(job){
  if(!job||!jobStates.has(job.state))return "Unknown";
  if(job.state==="exited")return jobSucceeded(job)?"Completed":Number.isSafeInteger(job.exitCode)||job.signal?"Failed":"Outcome unknown";
  return {"accepted":"Waiting to start","running":"Running","cancel-requested":"Cancelling…","cancelled":"Cancelled","outcome-unknown":"Outcome unknown"}[job.state];
}
function normalizeJob(job){
  return job&&id(job.jobId)&&jobStates.has(job.state)?{jobId:job.jobId,state:job.state,exitCode:Number.isSafeInteger(job.exitCode)?job.exitCode:null,signal:id(job.signal)?job.signal:null}:null;
}
function normalizeSession(s){
  if(!s||!id(s.taskSessionId))return null;
  const workspace=s.workspace&&modes.has(s.workspace.mode)?{kind:["git","artifact","research","desktop","read-only"].includes(s.workspace.kind)?s.workspace.kind:"unknown",mode:s.workspace.mode,state:["pending","ready","failed"].includes(s.workspace.state)?s.workspace.state:"unknown",label:str(s.workspace.label)}:null;
  const activity=list(s.activity,LIMITS.activity).filter(e=>e&&id(e.requestId)).map(e=>({requestId:e.requestId,at:str(e.at,40),action:str(e.action,128),type:str(e.type,64),operation:str(e.operation,160),path:str(e.path,1024),durationMs:Number.isFinite(e.durationMs)?e.durationMs:null,ok:typeof e.ok==="boolean"?e.ok:null}));
  const output=typeof s.output?.text==="string"?{text:str(s.output.text,LIMITS.outputChars),truncated:s.output.truncated===true||s.output.text.length>LIMITS.outputChars}:null;
  return {taskSessionId:s.taskSessionId,title:str(s.title,200).trim()?str(s.title,200):"Untitled session",project:str(s.project,200),createdAt:str(s.createdAt,40),updatedAt:str(s.updatedAt,40),taskKey:str(s.taskKey,64),status:statusSet.has(s.status)?s.status:"unknown",workspace,job:normalizeJob(s.job),jobs:list(s.jobs,24).map(normalizeJob).filter(Boolean),activity,
    changes:list(s.changes,LIMITS.changes).filter(v=>typeof v==="string").map(v=>str(v,1024)),output,
    evidence:list(s.evidence,16).filter(e=>e&&id(e.evidenceId)&&id(e.checkId)).map(e=>({evidenceId:e.evidenceId,checkId:e.checkId,kind:str(e.kind,24),outcome:str(e.outcome,24),observedAt:str(e.observedAt,40)})),
    blockers:list(s.blockers,8).map(v=>str(v,512)),summary:str(s.summary,1000),indexState:str(s.indexState,64)||"not-assessed",historyGap:s.historyGap===true,
    detailPartial:s.detailPartial===true||(s.activity?.length??0)>LIMITS.activity||(s.changes?.length??0)>LIMITS.changes};
}
export function normalizeSnapshot(raw){
  if(!raw||raw.apiVersion!==FULL_API_VERSION||!id(raw.ownerEpoch)||!validCursor(raw.cursor)||raw.cursor.producerEpoch!==raw.ownerEpoch)throw new Error("Invalid presentation snapshot");
  if(new TextEncoder().encode(JSON.stringify(raw)).byteLength>FULL_LIMITS.frameBytes)throw new Error("Presentation snapshot too large");
  const sessions=[],seen=new Set();
  for(const s of list(raw.sessionAccess==="unavailable"?[]:raw.sessions,LIMITS.sessions)){
    const session=normalizeSession(s);
    if(!session||seen.has(session.taskSessionId))continue;
    seen.add(session.taskSessionId);sessions.push(session);
  }
  const commands=Object.fromEntries(ACTIONS.map(action=>[action,{available:raw.commands?.[action]?.available===true,reason:str(raw.commands?.[action]?.reason,128)||"Unavailable from this host"}]));
  return {apiVersion:FULL_API_VERSION,ownerEpoch:raw.ownerEpoch,scopeId:id(raw.scopeId)?raw.scopeId:null,cursor:{consumerId:raw.cursor.consumerId,producerEpoch:raw.cursor.producerEpoch,sequence:raw.cursor.sequence},
    sessions,sessionAccess:raw.sessionAccess==="unavailable"?"unavailable":"available",monitor:raw.monitor&&typeof raw.monitor==="object"?{agentName:str(raw.monitor.agentName,128),version:str(raw.monitor.version,64),relayHost:str(raw.monitor.relayHost,200),connection:str(raw.monitor.connection,64),calls:Number(raw.monitor.calls)||0,errors:Number(raw.monitor.errors)||0,active:Number(raw.monitor.active)||0,uptimeSeconds:Number(raw.monitor.uptimeSeconds)||0,reconnects:Number(raw.monitor.reconnects)||0,terminalEnabled:raw.monitor.terminalEnabled===true,desktopEnabled:raw.monitor.desktopEnabled===true,learnEvents:Number(raw.monitor.learnEvents)||0,activity:list(raw.sessionAccess==="unavailable"?[]:raw.monitor.activity,40).filter(e=>e&&typeof e==="object").map(e=>({requestId:id(e.requestId)?e.requestId:"",at:str(e.at,40),time:str(e.time,16),type:str(e.type,32),action:str(e.action,100),category:str(e.category,32),icon:str(e.icon,8),operation:str(e.operation,128),project:str(e.project,64),status:str(e.status,16),ok:typeof e.ok==="boolean"?e.ok:null,durationMs:Number.isFinite(e.durationMs)?e.durationMs:null}))}:null,detail:raw.sessionAccess==="unavailable"?null:normalizeSession(raw.detail),selectedUnavailable:raw.selectedUnavailable===true,next:id(raw.next)?raw.next:null,commands,terminalEnabled:raw.terminalEnabled===true,activityRetention:str(raw.activityRetention,240),
    partial:raw.partial===true||(raw.sessions?.length??0)>LIMITS.sessions};
}
function errorMessage(error){
  const code=typeof error==="string"?error:error?.message;
  if(code==="full_outcome_unknown")return "Outcome unknown. Refresh before retrying; the same request key is retained.";
  if(code==="full_presentation_permission_denied")return "This action is not permitted by the current local settings.";
  if(code==="full_revision_conflict")return "State changed. Refresh and review the current values.";
  if(typeof code==="string"&&/^full_[a-z0-9_]+$/.test(code))return code.replace(/^full_/,"").replaceAll("_"," ");
  return "Action unavailable. Refresh and check the connection.";
}
const authorityDenied=error=>["full_presentation_permission_denied","full_desktop_authorization_unavailable"].includes(typeof error==="string"?error:error?.message);
export function createPresentationModel({snapshot,command,notify=()=>{},restoreSelection=()=>null,rememberSelection=()=>{},restoreTab=()=>"Activity"}){
  let generation=0,outputGeneration=0,changesGeneration=0,disposed=false,eventCursor=null;
  // Delivery generations can expire before the transport releases its permit.
  // Keep physical flights separate and coalesce the latest snapshot intent.
  let refreshFlight=null,refreshAgain=false,commandFlight=false,outputFlight=false;
  let state={connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false,after:"",pages:[],busy:false,actionError:null,actionNotice:null,output:null,outputLoading:false,changes:null,diff:null,changesLoading:false,diffLoading:false};
  const update=patch=>{if(disposed)return;state={...state,...patch};notify(state);};
  const remember=selectedId=>{if(state.snapshot?.scopeId)try{rememberSelection(state.snapshot.scopeId,selectedId);}catch{}};
  const clearOutput=()=>{outputGeneration++;changesGeneration++;return {output:null,outputLoading:outputFlight,changes:null,diff:null};};
  const queueCurrent=()=>{if(refreshFlight||commandFlight)refreshAgain=true;};
  const denyAccess=error=>{generation++;refreshAgain=false;remember(null);update({connection:"denied",loading:!!refreshFlight,snapshot:null,selectedId:null,tab:"Activity",...clearOutput(),error:"Current access was denied. Displayed data was cleared.",actionError:errorMessage(error),actionNotice:null});};
  async function refreshOnce(){
    const request=++generation,selectedId=state.selectedId;
    try{
      const next=normalizeSnapshot(await snapshot({selectedId,after:state.after}));
      if(disposed||request!==generation)return;
      const sameScope=next.scopeId&&next.scopeId===state.snapshot?.scopeId;
      const sameEpoch=state.snapshot?.ownerEpoch===next.ownerEpoch&&state.snapshot?.cursor.consumerId===next.cursor.consumerId;
      if((state.snapshot?.scopeId===next.scopeId&&sameEpoch&&next.cursor.sequence<state.snapshot.cursor.sequence)||
        (eventCursor?.consumerId===next.cursor.consumerId&&eventCursor.producerEpoch===next.cursor.producerEpoch&&next.cursor.sequence<eventCursor.sequence))return;
      let chosen=selectedId,tab=state.tab;
      const changedScope=state.snapshot&&state.snapshot.scopeId!==next.scopeId;
      if(changedScope||!sameScope&&!sameEpoch){
        chosen=null;
        tab="Activity";
        if(next.scopeId)try{const restored=restoreSelection(next.scopeId);if(id(restored)){chosen=restored;const savedTab=restoreTab(next.scopeId);if(["Activity","Changes","Output","Evidence"].includes(savedTab))tab=savedTab;}}catch{}
      }
      if(!next.scopeId&&!next.sessions.some(s=>s.taskSessionId===chosen))chosen=null;
      // Missing from a paginated list is not deletion. Only the current
      // authenticated detail lookup may invalidate this exact selection.
      const unavailable=(next.selectedUnavailable||next.sessionAccess==="unavailable")&&id(selectedId)&&chosen===selectedId;
      if(unavailable){chosen=null;tab="Activity";next.detail=null;next.sessions=next.sessions.filter(s=>s.taskSessionId!==selectedId);}
      const outputReset=changedScope||!sameEpoch||chosen!==state.selectedId||unavailable||next.sessionAccess==="unavailable"?clearOutput():{};
      update({snapshot:next,selectedId:chosen,tab,connection:"connected",error:null,gap:false,...outputReset,
        ...(state.connection==="denied"?{actionError:null}:{}),
        ...(unavailable?{actionError:null,actionNotice:"Selected session is unavailable. Its local view and saved selection were cleared."}:{})});
      if(unavailable)remember(null);
      // Restore under the new authenticated scope after this physical request
      // drains; never recurse into the snapshot transport's single permit.
      if(chosen&&chosen!==selectedId)refreshAgain=true;
    }catch(error){
      if(disposed||request!==generation)return;
      if(authorityDenied(error))denyAccess(error);
      else{outputGeneration++;changesGeneration++;update({connection:"disconnected",outputLoading:outputFlight,changes:state.changes?{...state.changes,stale:true}:null,error:"Host snapshot unavailable. Any displayed data is stale."});}
    }
  }
  async function runCommand(action,input,output=false){
    commandFlight=true;outputFlight=output;
    update({busy:true,outputLoading:outputFlight});
    try{return await command(action,input);}
    finally{
      // Release on actual settlement, before an ACK's follow-up snapshot.
      commandFlight=false;outputFlight=false;
      update({busy:false,outputLoading:false});
    }
  }
  async function drainAfterCommand(){
    if(refreshAgain&&!refreshFlight&&!disposed)await api.refresh();
  }
  const api={
    get state(){return state;},
    select(value){
      if(!id(value))return;
      generation++;outputGeneration++;changesGeneration++;queueCurrent();
      update({selectedId:value,loading:!!refreshFlight,output:null,outputLoading:outputFlight,changes:null,diff:null,actionError:null,actionNotice:null});remember(value);
    },
    clearSelection(){generation++;outputGeneration++;changesGeneration++;queueCurrent();update({selectedId:null,tab:"Activity",loading:!!refreshFlight,output:null,outputLoading:outputFlight,changes:null,diff:null});remember(null);},
    setTab(tab){if(["Activity","Changes","Output","Evidence"].includes(tab))update({tab});},
    refresh(){
      if(disposed)return Promise.resolve();
      refreshAgain=true;
      if(refreshFlight){generation++;return refreshFlight;}
      // Install the gate before invoking user/transport callbacks. All callers
      // await the real drain, including any single coalesced follow-up.
      let resolve,reject;
      const flight=new Promise((yes,no)=>{resolve=yes;reject=no;});
      refreshFlight=flight;
      void (async()=>{
        try{
          update({loading:true});
          while(refreshAgain&&!disposed){refreshAgain=false;await refreshOnce();}
        }finally{refreshFlight=null;update({loading:false});}
      })().then(resolve,reject);
      return flight;
    },
    async nextPage(){const next=state.snapshot?.next;if(!next||state.loading)return;update({pages:[...state.pages,state.after].slice(-100),after:next});await api.refresh();},
    async previousPage(){if(!state.pages.length||state.loading)return;const pages=state.pages.slice();const after=pages.pop();update({pages,after});await api.refresh();},
    async act(action,input){
      if(action!=="agent.quit"||commandFlight||disposed||typeof command!=="function"||!state.snapshot?.commands[action]?.available)return null;
      update({actionError:null,actionNotice:null});
      try{return await runCommand(action,input);}
      catch(error){if(!disposed)update({actionError:errorMessage(error)});return null;}
      finally{await drainAfterCommand();}
    },
    async loadOutput(jobId,{reset=false}={}){
      if(!id(jobId)||!state.selectedId||commandFlight||disposed||typeof command!=="function")return;
      const taskSessionId=state.selectedId,scope=state.snapshot?.scopeId,request=++outputGeneration;
      const previous=!reset&&state.output?.jobId===jobId?state.output:null;
      update({actionError:null});
      try{
        const result=await runCommand("job.output",{taskSessionId,jobId,afterSeq:previous?.nextSeq??0},true);
        if(disposed||request!==outputGeneration||taskSessionId!==state.selectedId||scope!==state.snapshot?.scopeId)return;
        const joined=(previous?.text??"")+str(result.text,LIMITS.outputChars);
        update({output:{jobId,text:joined.slice(-LIMITS.outputChars),nextSeq:result.nextSeq??0,hasMore:result.hasMore===true,truncated:result.truncated===true||previous?.truncated===true||joined.length>LIMITS.outputChars,unavailable:result.outputAvailable!==true}});
      }catch(error){if(!disposed&&request===outputGeneration&&scope===state.snapshot?.scopeId){if(authorityDenied(error))denyAccess(error);else update({actionError:errorMessage(error)});}}
      finally{await drainAfterCommand();}
    },

    invalidateChanges(){changesGeneration++;update({changes:state.changes?{...state.changes,stale:true}:null,diff:null});},
    async loadChanges(){
      if(!state.selectedId||commandFlight||disposed||typeof command!=="function")return;
      const taskSessionId=state.selectedId,scope=state.snapshot?.scopeId,request=++changesGeneration;
      if(!state.snapshot?.commands["changes.list"]?.available){update({changes:{taskSessionId,state:"unavailable",files:[],reason:"Changes are unavailable from this agent.",stale:false},diff:null});return;}
      update({changesLoading:true,actionError:null});
      try{
        const raw=await runCommand("changes.list",{taskSessionId});
        if(disposed||request!==changesGeneration||taskSessionId!==state.selectedId||scope!==state.snapshot?.scopeId)return;
        if(raw?.taskSessionId!==taskSessionId||!["ready","unavailable"].includes(raw.state))throw Error("invalid_changes_response");
        const seen=new Set(),files=list(raw.files,LIMITS.changes).filter(f=>f&&typeof f.path==="string"&&f.path&&f.path.length<=1024&&!seen.has(f.path)&&seen.add(f.path)).map(f=>({
          path:str(f.path,1024),previousPath:str(f.previousPath,1024),status:["modified","added","deleted","renamed","untracked","conflicted","type-changed"].includes(f.status)?f.status:"unknown",
          additions:count(f.additions),deletions:count(f.deletions),binary:typeof f.binary==="boolean"?f.binary:null
        }));
        update({changes:{taskSessionId,workspaceId:str(raw.workspaceId,128),state:raw.state,observedAt:str(raw.observedAt,40),files,
          truncated:raw.truncated===true||(raw.files?.length??0)>files.length,reason:str(raw.reason,256),stale:false},diff:null});
      }catch(error){
        if(!disposed&&request===changesGeneration&&taskSessionId===state.selectedId&&scope===state.snapshot?.scopeId){
          if(authorityDenied(error))denyAccess(error);
          else update({changes:{taskSessionId,state:"unavailable",files:[],reason:"Changes unavailable. Try refreshing.",stale:false},diff:null});
        }
      }finally{update({changesLoading:false});await drainAfterCommand();}
    },
    async loadDiff(relativePath){
      if(typeof relativePath!=="string"||!state.selectedId||commandFlight||disposed||typeof command!=="function")return;
      if(!state.changes?.files?.some(f=>f.path===relativePath))return;
      const taskSessionId=state.selectedId,scope=state.snapshot?.scopeId,request=++changesGeneration;
      if(!state.snapshot?.commands["changes.diff"]?.available){update({diff:{taskSessionId,relativePath,state:"unavailable",text:"",reason:"Diff unavailable from this agent."}});return;}
      update({diffLoading:true,diff:null,actionError:null});
      try{
        const raw=await runCommand("changes.diff",{taskSessionId,relativePath});
        if(disposed||request!==changesGeneration||taskSessionId!==state.selectedId||scope!==state.snapshot?.scopeId)return;
        if(raw?.taskSessionId!==taskSessionId||raw.relativePath!==relativePath||!["ready","unavailable"].includes(raw.state))throw Error("invalid_diff_response");
        update({diff:{taskSessionId,relativePath,state:raw.state,text:str(raw.text,LIMITS.diffChars),observedAt:str(raw.observedAt,40),
          additions:count(raw.additions),deletions:count(raw.deletions),binary:raw.binary===true,
          truncated:raw.truncated===true||(raw.text?.length??0)>LIMITS.diffChars,reason:str(raw.reason,256)}});
      }catch(error){
        if(!disposed&&request===changesGeneration&&taskSessionId===state.selectedId&&scope===state.snapshot?.scopeId){
          if(authorityDenied(error))denyAccess(error);
          else update({diff:{taskSessionId,relativePath,state:"unavailable",text:"",reason:"Diff unavailable. Try refreshing."}});
        }
      }finally{update({diffLoading:false});await drainAfterCommand();}
    },
    disconnected(){generation++;outputGeneration++;changesGeneration++;refreshAgain=false;update({connection:state.connection==="denied"?"denied":"disconnected",loading:!!refreshFlight,outputLoading:outputFlight,changes:state.changes?{...state.changes,stale:true}:null,error:state.connection==="denied"?state.error:"Host disconnected. Any displayed data is stale."});},
    events(message){
      if(disposed||!message||message.kind!=="events")return false;
      const cursor=message.cursor,previous=state.snapshot?.cursor;
      if(!validCursor(cursor))return false;
      if(previous&&cursor.consumerId!==previous.consumerId)return false;
      const latest=Math.max(-1,...[previous,eventCursor].filter(value=>value?.consumerId===cursor.consumerId&&value.producerEpoch===cursor.producerEpoch).map(value=>value.sequence));
      if(cursor.sequence<=latest&&!message.gap)return false;
      eventCursor={consumerId:cursor.consumerId,producerEpoch:cursor.producerEpoch,sequence:Math.max(cursor.sequence,latest)};
      // Invalidate delivery immediately without pretending its physical
      // snapshot/command permit has been released. A pending flight drains
      // the latest view itself; otherwise the UI's event debounce schedules it.
      generation++;outputGeneration++;queueCurrent();
      update({loading:!!refreshFlight,outputLoading:outputFlight,gap:message.gap===true||!!previous&&cursor.producerEpoch!==previous.producerEpoch});return true;
    },
    dispose(){disposed=true;generation++;outputGeneration++;changesGeneration++;refreshAgain=false;}
  };
  return api;
}
