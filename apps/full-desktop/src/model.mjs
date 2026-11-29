import { FULL_API_VERSION, FULL_LIMITS, jobSucceeded } from "../../../packages/full-contracts/index.mjs";

// UI-local projection only. The host must authorize and redact each value before
// returning it. Never use a presentation row as an authorization credential.
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id=v=>typeof v==="string"&&ID.test(v);
const str=(v,n=512)=>typeof v==="string"?v.slice(0,n):"";
const list=(v,n)=>Array.isArray(v)?v.slice(0,n):[];
const jobStates=new Set(["accepted","running","cancel-requested","exited","cancelled","outcome-unknown"]);
const modes=new Set(["isolated","shared","main","none"]);
const statusSet=new Set(["pending","running","blocked","ready-for-review","completed","failed","cancelled","outcome-unknown"]);
const validCursor=v=>v&&id(v.consumerId)&&id(v.producerEpoch)&&Number.isSafeInteger(v.sequence)&&v.sequence>=0;
export const LIMITS=Object.freeze({sessions:100,activity:100,changes:100,outputChars:12000});
export function jobLabel(job){
  if(!job||!jobStates.has(job.state))return "Unknown";
  if(job.state==="exited")return jobSucceeded(job)?"Exited · success":Number.isSafeInteger(job.exitCode)||job.signal?"Exited · failure":"Exited · outcome unknown";
  return {"accepted":"Accepted · not started","running":"Running","cancel-requested":"Cancellation requested","cancelled":"Cancelled · confirmed","outcome-unknown":"Outcome unknown"}[job.state];
}
export function normalizeSnapshot(raw){
  if(!raw||raw.apiVersion!==FULL_API_VERSION||!id(raw.ownerEpoch)||!validCursor(raw.cursor)||raw.cursor.producerEpoch!==raw.ownerEpoch)throw new Error("Invalid presentation snapshot");
  if(new TextEncoder().encode(JSON.stringify(raw)).byteLength>FULL_LIMITS.frameBytes)throw new Error("Presentation snapshot too large");
  const sessions=[],seen=new Set();
  for(const s of list(raw.sessions,LIMITS.sessions)){
    if(!s||!id(s.taskSessionId)||seen.has(s.taskSessionId))continue;
    seen.add(s.taskSessionId);
    const job=s.job&&id(s.job.jobId)&&jobStates.has(s.job.state)?{jobId:s.job.jobId,state:s.job.state,exitCode:Number.isSafeInteger(s.job.exitCode)?s.job.exitCode:null,signal:id(s.job.signal)?s.job.signal:null}:null;
    const workspace=s.workspace&&modes.has(s.workspace.mode)?{mode:s.workspace.mode,state:["pending","ready","failed"].includes(s.workspace.state)?s.workspace.state:"unknown",label:str(s.workspace.label)}:null;
    const activity=list(s.activity,LIMITS.activity).filter(e=>e&&id(e.requestId)).map(e=>({requestId:e.requestId,at:str(e.at,40),action:str(e.action,128),type:str(e.type,64),ok:typeof e.ok==="boolean"?e.ok:null}));
    const output=typeof s.output?.text==="string"?{text:str(s.output.text,LIMITS.outputChars),truncated:s.output.truncated===true||s.output.text.length>LIMITS.outputChars}:null;
    sessions.push({taskSessionId:s.taskSessionId,title:str(s.title,200)||s.taskSessionId,project:str(s.project,200),status:statusSet.has(s.status)?s.status:"unknown",workspace,job,activity,changes:list(s.changes,LIMITS.changes).filter(v=>typeof v==="string").map(v=>str(v,1024)),output,detailPartial:s.detailPartial===true||(s.activity?.length??0)>LIMITS.activity||(s.changes?.length??0)>LIMITS.changes});
  }
  return {apiVersion:FULL_API_VERSION,ownerEpoch:raw.ownerEpoch,cursor:{consumerId:raw.cursor.consumerId,producerEpoch:raw.cursor.producerEpoch,sequence:raw.cursor.sequence},sessions,partial:raw.partial===true||(raw.sessions?.length??0)>LIMITS.sessions};
}
export function createPresentationModel({snapshot,notify=()=>{}}){
  let generation=0,disposed=false;
  let state={connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false};
  const update=patch=>{if(disposed)return;state={...state,...patch};notify(state);};
  return {
    get state(){return state;},
    select(id){if(state.snapshot?.sessions.some(s=>s.taskSessionId===id))update({selectedId:id});},
    setTab(tab){if(["Activity","Changes","Output"].includes(tab))update({tab});},
    async refresh(){
      const request=++generation;update({loading:true});
      try{
        const next=normalizeSnapshot(await snapshot());
        if(disposed||request!==generation)return;
        const sameEpoch=state.snapshot?.ownerEpoch===next.ownerEpoch&&state.snapshot?.cursor.consumerId===next.cursor.consumerId;
        if(sameEpoch&&next.cursor.sequence<state.snapshot.cursor.sequence){update({loading:false});return;}
        const selectedId=sameEpoch&&next.sessions.some(s=>s.taskSessionId===state.selectedId)?state.selectedId:null;
        update({snapshot:next,selectedId,connection:"connected",loading:false,error:null,gap:false});
      }catch{
        if(disposed||request!==generation)return;
        update({connection:"disconnected",loading:false,error:"Host snapshot unavailable. Any displayed data is stale."});
      }
    },
    disconnected(){generation++;update({connection:"disconnected",loading:false,error:"Host disconnected. Any displayed data is stale."});},
    events(message){
      if(disposed||!message||message.kind!=="events")return false;
      const cursor=message.cursor,previous=state.snapshot?.cursor;
      if(!validCursor(cursor))return false;
      if(!previous)return true;
      if(cursor.consumerId!==previous.consumerId)return false;
      if(cursor.producerEpoch===previous.producerEpoch&&cursor.sequence<=previous.sequence&&!message.gap)return false;
      update({gap:message.gap===true||cursor.producerEpoch!==previous.producerEpoch});return true;
    },
    dispose(){disposed=true;generation++;}
  };
}
