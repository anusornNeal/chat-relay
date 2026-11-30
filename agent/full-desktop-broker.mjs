import fs from "node:fs/promises";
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
export function redactPresentationText(value,max=12000){
  // Best-effort display redaction, not a claim to recognize arbitrary secrets.
  return text(value,max).replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,"[private key redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi,"$1[redacted]")
    .replace(/\b((?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,"$1[redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g,"[credential redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,"$1[redacted]@")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,"");
}
const jobView=job=>job?{jobId:job.jobId,state:job.state,exitCode:job.exitCode??null,signal:job.signal??null}:null;
const safeSession=s=>({taskSessionId:s.taskSessionId,title:redactPresentationText(s.title,200),project:redactPresentationText(s.projectKey,200),status:s.status,revision:s.revision,activity:[],changes:[]});

/** Account-bound local GUI adapter. UI input never selects principal or scopes.
 * All effects still use Core's current roots, scheduler and durable host. */
export function createDesktopService({principal,dispatch,allowTerminal=false,authorizePrincipal}){
  require(principal&&id(principal.accountId)&&id(principal.agentId)&&Array.isArray(principal.scopes)&&principal.scopes.includes("read")&&typeof dispatch==="function","full_invalid_presentation_configuration");
  principal={accountId:principal.accountId,agentId:principal.agentId,scopes:[...principal.scopes]};
  const activities=new Map();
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
  const permitted=(operation,input)=>{
    const parsed=parseRemoteFullRequest({operation,input});
    require(parsed.requiredScopes.every(scope=>currentScopes.includes(scope))&&(!parsed.requiredScopes.includes("terminal")||allowTerminal),"full_presentation_permission_denied");
    return createAuthorizedFullInvocation({operation:parsed.operation,input:parsed.input},{accountId:principal.accountId,agentId:principal.agentId});
  };
  async function call(operation,input,signal){
    require(!signal?.aborted,"full_cancelled_before_start");
    const result=await dispatch(permitted(operation,input));
    require(result?.ok===true,result?.error??"full_presentation_failed");
    return result.result;
  }
  function commandAvailability(){
  const writable=currentScopes.includes("write"),terminal=allowTerminal&&currentScopes.includes("terminal");
  return {
    "session.create":{available:writable,reason:writable?null:"Write permission unavailable"},
    "session.resume":{available:writable,reason:writable?null:"Write permission unavailable"},
    "session.new-attempt":{available:writable,reason:writable?null:"Write permission unavailable"},
    "workspace.ensure":{available:writable,reason:writable?null:"Write permission unavailable"},
    "job.output":{available:terminal,reason:terminal?null:"Local terminal permission unavailable"},
    "job.cancel":{available:writable&&terminal,reason:writable&&terminal?null:"Local terminal permission unavailable"}
  };}
  const scopeId=createHash("sha256").update(JSON.stringify([principal.accountId,principal.agentId])).digest("hex").slice(0,32);
  function completed(parsed,result){
    if(parsed?.principal?.accountId!==principal.accountId||parsed.principal.agentId!==principal.agentId)return false;
    // Reads performed to render the GUI must never invalidate that same GUI;
    // otherwise each refresh would create a self-sustaining request loop.
    if(["full.session.list","full.session.snapshot","full.session.export","full.session.delete","full.job.read"].includes(parsed.operation))return false;
    const taskSessionId=parsed.input?.taskSessionId??result?.result?.session?.taskSessionId;
    if(!id(taskSessionId))return true;
    const previous=activities.get(taskSessionId)??[];
    previous.push({requestId:randomUUID(),at:new Date().toISOString(),type:"tool.completed",action:parsed.operation,ok:result?.ok===true});
    if(previous.length>32)previous.shift();
    activities.delete(taskSessionId);activities.set(taskSessionId,previous);
    while(activities.size>32)activities.delete(activities.keys().next().value);
    return true;
  }
  function forgetSession(owner){
    if(owner?.accountId!==principal.accountId||owner.agentId!==principal.agentId||!id(owner.taskSessionId))return false;
    activities.delete(owner.taskSessionId);return true;
  }
  async function snapshot({consumerId,cursor,input={},signal}){
    require(exact(input,["selectedId","after"])&&(input.selectedId===undefined||input.selectedId===null||id(input.selectedId))&&(input.after===undefined||input.after===""||id(input.after)),"full_invalid_presentation_input");
    await refreshAuthority(false,signal);
    const commands=commandAvailability(),terminal=allowTerminal&&currentScopes.includes("terminal");
    const listed=await call("full.session.list",{after:input.after??"",limit:32},signal);
    const sessions=listed.items.map(safeSession);
    let detail=null,selectedUnavailable=false;
    if(input.selectedId){
      let source;
      try{source=await call("full.session.snapshot",{taskSessionId:input.selectedId,consumerId},signal);}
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
      detail={...safeSession(source.session),workspace:source.workspace?{workspaceId:source.workspace.workspaceId,kind:source.workspace.workspaceKind,mode:source.workspace.mode,state:source.workspace.state,label:redactPresentationText(source.workspace.branch,200)}:null,
        job:jobView(rawJobs.find(j=>!jobIsSettled(j))??rawJobs[0]),jobs,
        activity:(activities.get(input.selectedId)??[]).slice(-32),
        changes:(facts.changedFiles??[]).slice(0,100).map(p=>redactPresentationText(p,512)),
        evidence:(facts.evidence??[]).slice(-16).map(e=>({evidenceId:e.evidenceId,checkId:e.checkId,kind:e.kind,outcome:e.outcome,observedAt:e.observedAt})),
        blockers:(facts.blockers??[]).slice(0,8).map(p=>redactPresentationText(p,512)),
        summary:redactPresentationText(facts.summary,1000),indexState:"not-assessed",
        detailPartial:source.historyOmitted>0||source.jobSummary?.omitted>0||source.claimSummary?.omitted>0||(facts.changedFiles?.length??0)>100||(facts.evidence?.length??0)>16,
        historyGap:source.gap===true};
      }
    }
    const view={apiVersion:FULL_API_VERSION,ownerEpoch:cursor.producerEpoch,scopeId,cursor,sessions,detail,selectedUnavailable,next:listed.next,partial:!!listed.next,commands,terminalEnabled:terminal,activityRetention:"Last 32 local requests per selected session; older activity may be unavailable"};
    // Bound encoded UTF-8, including long Thai titles and escaped text. Keep
    // durable identity/state, then trim optional detail with a visible gap.
    const bytes=()=>Buffer.byteLength(JSON.stringify(view));
    for(const key of ["activity","changes","evidence","blockers"]){
      while(bytes()>56000&&detail?.[key]?.length){detail[key].pop();detail.detailPartial=true;}
    }
    while(bytes()>56000&&sessions.length>1){sessions.pop();view.next=sessions.at(-1).taskSessionId;view.partial=true;}
    require(bytes()<=56000,"full_response_too_large");
    return view;
  }
  async function command({action,input,signal}){
    require(Object.hasOwn(commandAvailability(),action)&&record(input),"full_invalid_presentation_input");
    await refreshAuthority(true,signal);
    const commands=commandAvailability();
    require(Object.hasOwn(commands,action)&&commands[action].available,"full_presentation_permission_denied");
    require(record(input),"full_invalid_presentation_input");
    if(action.startsWith("session.")){
      require(exact(input,["taskSessionId","idempotencyKey","title","projectKey"]),"full_invalid_presentation_input");
      const intent=action==="session.create"?"create":action==="session.resume"?"resume":"new-attempt";
      const result=await call("full.session.ensure",{...input,intent},signal);
      return {acknowledged:result.acknowledged,disposition:result.disposition,session:result.session?{taskSessionId:result.session.taskSessionId,title:redactPresentationText(result.session.title,200)}:undefined,candidates:result.candidates};
    }
    if(action==="workspace.ensure"){
      require(exact(input,["taskSessionId","kind","mode","repoPath","sharedPath","baseRef","artifactRoot"]),"full_invalid_presentation_input");
      return await call("full.workspace.ensure",input,signal);
    }
    require(exact(input,action==="job.output"?["taskSessionId","jobId","afterSeq"]:["taskSessionId","jobId"]),"full_invalid_presentation_input");
    if(action==="job.cancel"){
      const result=await call("full.job.cancel",input,signal);
      return {job:jobView(result.job),requested:result.requested===true,stopConfirmed:jobIsSettled(result.job)};
    }
    const result=await call("full.job.read",input,signal);
    // Chunks are joined before redaction so common credentials split across
    // adjacent chunks are still recognized. Never retain output in the broker.
    const raw=(result.chunks??[]).map(c=>c.text??"").join("");
    return {job:jobView(result.job),text:redactPresentationText(raw),nextSeq:result.nextSeq??0,hasMore:result.hasMore===true,truncated:result.truncated===true||raw.length>12000,outputAvailable:result.outputAvailable===true,redaction:"best-effort"};
  }
  return Object.freeze({snapshot,command,completed,forgetSession,scopeId,authorize:({signal}={})=>refreshAuthority(true,signal),get commands(){return commandAvailability();}});
}

export async function createFullDesktopBroker({host,artifact,sessionDirectory,principal,dispatch,allowTerminal=false,authorizePrincipal}){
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
  const service=createDesktopService({principal,dispatch,allowTerminal,authorizePrincipal});
  const boundAccountId=principal.accountId;
  const presentation=await createPresentationEndpoint({ownerEpoch:host.ownerEpoch,directory:path.join(sessionDirectory,"presentation"),snapshot:service.snapshot,command:service.command});
  let child,closed=false,exitResult=null,state="closed",opening=null,openController=null,closing=null;
  const alive=value=>value&&value.exitCode===null&&value.signalCode===null;
  const stop=value=>{if(alive(value)&&!value.killed)value.kill();};
  const environmentKeys=new Set(["path","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all","display","wayland_display","xdg_runtime_dir","dbus_session_bus_address"]);
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>environmentKeys.has(key.toLowerCase())));
  const {endpoint,token}=presentation.bootstrap;
  async function open({accountId}={}){
    require(accountId===boundAccountId,"full_presentation_permission_denied");
    require(!closed&&host.available,"full_unavailable");
    if(opening)return opening;
    const controller=new AbortController(),signal=controller.signal;
    openController=controller;
    let launched=null,timer,onAbort;
    const check=()=>{if(signal.aborted)throw signal.reason;require(!closed&&host.available,"full_unavailable");};
    const execute=async()=>{
      await service.authorize({signal});check();
      if(alive(child))return {alreadyOpen:true};
      require(await binaryDigest(signal)===initialDigest,"full_invalid_gui_artifact");check();
      state="starting";exitResult=null;
      try{launched=spawn(binary,[],{windowsHide:false,stdio:"ignore",env:{...environment,RELAY_FULL_PRESENTATION_ENDPOINT:endpoint,RELAY_FULL_PRESENTATION_TOKEN:token,RELAY_FULL_PRESENTATION_EPOCH:host.ownerEpoch,RELAY_FULL_PRESENTATION_STATE:path.join(sessionDirectory,"gui-selection.json"),WEBVIEW2_USER_DATA_FOLDER:path.join(sessionDirectory,"webview")}});}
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
  try{await open({accountId:boundAccountId});}
  catch(error){await close();throw error;}
  return Object.freeze({
    get status(){return {state,pid:child?.pid??null,exit:exitResult,scopeId:service.scopeId};},
    completed(parsed,result){if(service.completed(parsed,result))invalidate({taskSessionId:parsed.input?.taskSessionId});},
    forgetSession(owner){if(service.forgetSession(owner))invalidate(owner);},
    invalidate,open,close
  });
}
