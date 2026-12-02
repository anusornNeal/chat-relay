import {FullContractError,FULL_API_VERSION} from "../../../full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_SESSION_OPERATIONS,REMOTE_SESSION_LIFECYCLE_OPERATIONS,REMOTE_WORKSPACE_OPERATIONS,REMOTE_INTELLIGENCE_OPERATIONS,REMOTE_JOB_OPERATIONS,JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION,WORKSPACE_BROKER_OPERATIONS,PRESENTATION_WORKSPACE_OPERATION,EDIT_BROKER_OPERATION,ISOLATION_BROKER_OPERATION,ARTIFACT_BROKER_OPERATION,DESKTOP_BROKER_OPERATION,INTELLIGENCE_BROKER_OPERATION,VERIFICATION_ASSESS_OPERATION,REMOTE_DIAGNOSTICS_OPERATIONS} from "../../../full-contracts/remote-session.mjs";
import {openSessionStore} from "../session/store.mjs";
import {createTaskRuntime} from "../tasks/runtime.mjs";
import {desktopSessionHandler} from "./desktop-provider.mjs";
import {projectSnapshot} from "./session-projection.mjs";
import {createSessionExporter} from "./session-export.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const ack=saved=>({acknowledged:saved.acknowledged,revision:saved.revision,taskSessionId:saved.session.taskSessionId,status:saved.session.status});
export function createSessionProvider(){
  let store=null,runtime=null,intelligence=null,verification=null,exporter=null,agentId=null,epoch=null,recoveryEnabled=false;
  const available=()=>!!store;
  async function initialize({ownerEpoch,configuration,allowedCapabilities}){
    if(configuration?.sessionDirectory===undefined)return;
    require(allowedCapabilities.includes("full.sessions"),"full_capability_unavailable");
    require(typeof configuration.agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(configuration.agentId),"full_unauthorized");
    agentId=configuration.agentId;epoch=ownerEpoch;recoveryEnabled=allowedCapabilities.includes("full.jobs.recovery");
    store=openSessionStore({directory:configuration.sessionDirectory,ownerEpoch});
    runtime=createTaskRuntime({store});
    if(allowedCapabilities.includes("full.sessions.lifecycle"))exporter=createSessionExporter({store});
    // Compatibility with older extended artifacts only. New artifacts do not
    // contain these providers or advertise their capabilities.
    if(allowedCapabilities.includes("full.intelligence")){
      const {createRemoteIntelligenceProvider}=await import("./intelligence-provider.mjs");
      intelligence=createRemoteIntelligenceProvider({store,taskRuntime:runtime,batchEnabled:allowedCapabilities.includes("full.intelligence.batch"),taskContextEnabled:allowedCapabilities.includes("full.intelligence.task-context"),taskContextExpandEnabled:allowedCapabilities.includes("full.intelligence.task-context.expand")});
      if(allowedCapabilities.includes("full.verification")){
        const {createRemoteVerificationProvider}=await import("./verification-provider.mjs");
        verification=createRemoteVerificationProvider({store,taskRuntime:runtime,intelligence});
      }
    }
  }
  async function close(){const previous=store,provider=intelligence;store=null;runtime=null;intelligence=null;verification=null;exporter=null;try{await provider?.close();}finally{previous?.close();}}
  const operations=Object.fromEntries(REMOTE_SESSION_OPERATIONS.map(operation=>[operation,{capability:"full.sessions",available,handler:async(payload,context)=>{
    require(available(),"full_unavailable");
    const call=parseAuthorizedFullInvocation(payload,agentId);
    require(call.operation===operation&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
    require(!context.signal.aborted,"full_cancelled_before_start");
    const args={...call.input,principal:call.principal};
    switch(operation){
      case "full.session.ensure":return store.ensure(args);
      case "full.session.list":return store.listSessions(args);
      case "full.session.snapshot":return projectSnapshot(store.snapshot({consumerId:"remote-client",...args}));
      case "full.session.acknowledge":return store.acknowledgeConsumer(args);
      case "full.task.checkpoint":return ack(runtime.checkpoint(args));
      case "full.task.plan":return ack(runtime.setPlan(args));
      case "full.task.phase":return ack(runtime.setPhase(args));
      case "full.task.narrative":return ack(runtime.reportNarrative(args));
      case "full.task.status":return ack(runtime.reportStatus(args));
      default:throw new FullContractError("full_capability_unavailable");
    }
  }}]));
  for(const operation of REMOTE_SESSION_LIFECYCLE_OPERATIONS)operations[operation]={
    capability:"full.sessions.lifecycle",available:()=>!!exporter,handler:async(payload,context)=>{
      require(available()&&exporter,"full_capability_unavailable");
      const call=parseAuthorizedFullInvocation(payload,agentId);
      require(call.operation===operation&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
      require(!context.signal.aborted,"full_cancelled_before_start");
      const args={...call.input,principal:call.principal};
      if(operation==="full.session.export")return exporter.page(args);
      store.checkDeleteSession(args);
      const commit=()=>{
        require(!context.signal.aborted,"full_cancelled_before_start");
        const result=store.deleteSession(args);
        require(result?.acknowledged===true,"full_commit_failed");
        return {acknowledged:true,taskSessionId:args.taskSessionId,deletion:"logical",workspaceFilesDeleted:false,forensicErasure:false};
      };
      return intelligence?intelligence.forgetSession({...args,signal:context.signal},commit):commit();
    }
  };
  operations[DESKTOP_BROKER_OPERATION]={capability:"full.desktop",available,handler:desktopSessionHandler(()=>({store,agentId}))};
  // The authenticated local monitor may inspect only the workspace belonging
  // to its already authorized session. Root refs never cross the WebView IPC.
  operations[PRESENTATION_WORKSPACE_OPERATION]={capability:"full.workspace.readonly",available,handler:async(payload,context)=>{
    const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
    require(available()&&call.operation==="full.session.snapshot"&&call.input.taskSessionId===context.taskSessionId&&!context.signal.aborted,"full_unauthorized");
    return store.workspaceSnapshot({principal:call.principal,taskSessionId:call.input.taskSessionId});
  }};
  // Private inherited-IPC surface. Only Core can supply the binding; public
  // request parsing deliberately excludes these operation names.
  for(const operation of [...WORKSPACE_BROKER_OPERATIONS,ISOLATION_BROKER_OPERATION,ARTIFACT_BROKER_OPERATION,EDIT_BROKER_OPERATION])operations[operation]={
    capability:operation===ISOLATION_BROKER_OPERATION?"full.workspace.isolated":operation===ARTIFACT_BROKER_OPERATION?"full.workspace.artifacts":operation===EDIT_BROKER_OPERATION?"full.workspace.edit":"full.workspace.readonly",available,handler:async(payload,context)=>{
      require(available(),"full_unavailable");
      const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
      require((REMOTE_WORKSPACE_OPERATIONS.includes(call.operation)||REMOTE_INTELLIGENCE_OPERATIONS.includes(call.operation)||REMOTE_JOB_OPERATIONS.includes(call.operation)||call.operation==="full.verification.assess")&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
      require(!context.signal.aborted,"full_cancelled_before_start");
      const args={principal:call.principal,taskSessionId:call.input.taskSessionId};
      if(operation==="full.internal.workspace.snapshot"||operation===EDIT_BROKER_OPERATION){
        require(operation===EDIT_BROKER_OPERATION?call.operation==="full.workspace.edit":call.operation!=="full.workspace.edit","full_unauthorized");
        return store.workspaceSnapshot(args);
      }
      require(call.operation==="full.workspace.ensure","full_unauthorized");
      const binding=payload.binding;
      const setter=binding?.workspaceKind==="artifact"?ARTIFACT_BROKER_OPERATION:binding?.mode==="isolated"?ISOLATION_BROKER_OPERATION:"full.internal.workspace.set";
      require(operation===setter,"full_capability_unavailable");
      require(binding?.taskSessionId===args.taskSessionId&&binding.workspaceKind===call.input.kind&&binding.mode===(call.input.mode??"none"),"full_invalid_workspace_binding");
      if(binding.workspaceKind==="artifact")require(binding.mode==="isolated"&&typeof call.input.artifactRoot==="string","full_invalid_workspace_binding");
      return store.setWorkspace({...args,expectedRevision:payload.expectedRevision,binding});
    }
  };
  operations[INTELLIGENCE_BROKER_OPERATION]={
    capability:"full.intelligence",available:()=>!!intelligence,handler:async(payload,context)=>{
      require(!!intelligence,"full_capability_unavailable");
      const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
      require(REMOTE_INTELLIGENCE_OPERATIONS.includes(call.operation)&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
      return intelligence.run(call,{workspaceId:payload.workspaceId,verifiedRoot:payload.verifiedRoot,signal:context.signal});
    }
  };
  operations[RESOURCE_HEALTH_OPERATION]={capability:"full.workspace.readonly",available,handler:async()=>store.unresolvedResources()};
  operations[JOB_BROKER_OPERATION]={capability:"full.jobs",available,handler:async(payload,context)=>{
    require(available()&&!context.signal.aborted,"full_unavailable");
    // Recovery is exclusively an inherited-IPC Core operation. Public callers
    // cannot supply proof, old epochs, private guard tokens or a global list.
    if(payload?.kind==="recovery-list"||payload?.kind==="recover"){
      require(recoveryEnabled,"full_capability_unavailable");
      return payload.kind==="recovery-list"?store.listRecoverableJobs({after:payload.after}):store.recoverOwnedJob({taskSessionId:payload.taskSessionId,jobId:payload.jobId,attemptId:payload.attemptId,previousOwnerEpoch:payload.previousOwnerEpoch,proof:payload.proof});
    }
    const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
    require(REMOTE_JOB_OPERATIONS.includes(call.operation)&&call.input.taskSessionId===context.taskSessionId&&!context.signal.aborted,"full_unauthorized");
    const args={principal:call.principal,taskSessionId:call.input.taskSessionId};
    const jobId=payload.jobId;
    // Start's job id is derived by Core; control calls must use the exact
    // public job identity. No public request accepts event/claim data.
    require(call.operation==="full.job.start"||call.input.jobId===jobId,"full_unauthorized");
    switch(payload.kind){
      case "lookup":return store.lookupOwnedJob({...args,jobId});
      case "reserve":{
        require(call.operation==="full.job.start","full_unauthorized");
        let observation;
        if(call.input.verificationCheckId){
          require(verification,"full_capability_unavailable");
          observation=await verification.prepare(call,{workspaceId:payload.workspaceId,verifiedRoot:payload.verifiedRoot,environment:payload.environment,jobId,attemptId:payload.attemptId,ownerEpoch:context.ownerEpoch,signal:context.signal});
        }
        require(!context.signal.aborted,"full_cancelled_before_start");
        return store.reserveOwnedJob({...args,jobId,workspaceId:payload.workspaceId,attemptId:payload.attemptId,requestFingerprint:payload.requestFingerprint,claims:payload.claims,verification:observation,recovery:payload.recovery});
      }
      case "event":
        require(call.operation==="full.job.start"||call.operation==="full.job.cancel","full_unauthorized");
        require(["running","cancel-requested"].includes(payload.event?.state),"full_invalid_job_event");
        return store.recordJobEvent({...args,jobId,event:payload.event});
      case "finish":{
        require(call.operation==="full.job.start","full_unauthorized");
        const job=store.lookupOwnedJob({...args,jobId});
        require(job,"full_unauthorized");
        let verificationOutcome;
        if(job.verification&&["exited","cancelled"].includes(payload.event?.state)&&!["exited","cancelled"].includes(job.state)){
          verificationOutcome=verification?await verification.finish(call,{job,verifiedRoot:payload.environment===job.verification.environment?payload.verifiedRoot:null,signal:context.signal}):{observationState:"unknown",observedAt:new Date().toISOString()};
        }
        // Even if observation fails, actual tree-stop proof can be committed.
        return store.finishOwnedJob({...args,jobId,event:payload.event,verificationOutcome});
      }
      default:throw new FullContractError("full_capability_unavailable");
    }
  }};
  for(const operation of ["full.verification.plan","full.verification.record",VERIFICATION_ASSESS_OPERATION])operations[operation]={
    capability:"full.verification",available:()=>!!verification,handler:async(payload,context)=>{
      const call=parseAuthorizedFullInvocation(operation===VERIFICATION_ASSESS_OPERATION?payload?.invocation:payload,agentId);
      require(!!verification&&call.operation===(operation===VERIFICATION_ASSESS_OPERATION?"full.verification.assess":operation)&&call.input.taskSessionId===context.taskSessionId&&!context.signal.aborted,"full_unauthorized");
      try{
        if(operation==="full.verification.plan")return verification.plan(call);
        if(operation==="full.verification.record")return await verification.record(call);
        return await verification.assess(call,{workspaceId:payload.workspaceId,verifiedRoot:payload.verifiedRoot,environment:payload.environment,signal:context.signal});
      }catch(error){if(!error?.code&&/^full_[a-z0-9_]+$/.test(error?.message??""))throw new FullContractError(error.message);throw error;}
    }
  };
  for(const operation of REMOTE_DIAGNOSTICS_OPERATIONS)operations[operation]={capability:"full.diagnostics",available,handler:async(payload,context)=>{
    const call=parseAuthorizedFullInvocation(payload,agentId);
    require(call.operation===operation&&call.input.taskSessionId===context.taskSessionId&&!context.signal.aborted,"full_unauthorized");
    const args={principal:call.principal,taskSessionId:call.input.taskSessionId};
    const task=runtime.read(args),projected=projectSnapshot(task),facts=task.session.facts;
    const workspace=projected.workspace;
    const revision=workspace?.workspaceKind==="git"&&workspace.state==="ready"?store.readWorkspaceRevision({...args,workspaceId:workspace.workspaceId}):null;
    return {task:{taskSessionId:task.session.taskSessionId,title:task.session.title,status:task.session.status,revision:task.session.revision,phase:task.taskRuntime.phase,steps:task.taskRuntime.steps.map(({stepId,title,state,outcomeKind,jobId})=>({stepId,title,state,outcomeKind,jobId})),unresolvedSteps:task.unresolvedSteps},
      workspace,publishedRevision:revision,jobs:projected.jobs,claims:task.claims,jobSummary:task.jobSummary,claimSummary:task.claimSummary,
      blockers:facts.blockers.slice(0,8),blockersOmitted:Math.max(0,facts.blockers.length-8),gates:{workspaceReady:workspace?.state==="ready",jobsUnresolved:task.jobSummary.unresolved,claimsUnresolved:task.claimSummary.unresolved,verificationPlanPresent:!!facts.verificationPlan,recordedEvidence:facts.evidence.length,qaStatus:"not-assessed"},
      provenance:task.provenance,partial:task.jobSummary.omitted>0||task.claimSummary.omitted>0||facts.blockers.length>8};
  }};
  return Object.freeze({initialize,close,available,operations,
    health(){return {available:true,ownerEpoch:epoch,providers:available()?["sessions"]:[]};},
    // GUI remains unavailable for production activation until memory and
    // authorization gates are met. No account-wide session feed by default.
    snapshot:async({consumerId})=>({apiVersion:FULL_API_VERSION,ownerEpoch:epoch,cursor:{consumerId,producerEpoch:epoch,sequence:0},sessions:[],partial:false})
  });
}
