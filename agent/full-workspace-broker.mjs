import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {canonicalFileResource} from "./full-resources.mjs";
import {ISOLATION_BROKER_OPERATION,ARTIFACT_BROKER_OPERATION,INTELLIGENCE_BROKER_OPERATION,REMOTE_INTELLIGENCE_OPERATIONS,REMOTE_JOB_OPERATIONS,RESOURCE_HEALTH_OPERATION,EDIT_BROKER_OPERATION,VERIFICATION_ASSESS_OPERATION,PRESENTATION_WORKSPACE_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {createRemoteJobBroker,AGENT_EFFECT_KEY} from "./full-job-broker.mjs";
import {verificationEnvironment} from "./full-native-job.mjs";
import {readPresentationChanges,presentationChangePath} from "./full-presentation-changes.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const within=(root,target)=>{
  const relative=path.relative(root,target);
  return relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep));
};
const samePath=(a,b)=>path.relative(a,b)==="";
const visibleBinding=({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit})=>({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit});
const safeBinding=(b,isolation,artifacts)=>b&&(["research","desktop","read-only"].includes(b.workspaceKind)&&b.mode==="none"||b.workspaceKind==="git"&&(["main","shared"].includes(b.mode)||isolation&&b.mode==="isolated")||artifacts&&b.workspaceKind==="artifact"&&b.mode==="isolated");
const MAX_READ_BYTES=8192,MAX_BATCH_RESPONSE=40000;
const encodedSize=value=>Buffer.byteLength(JSON.stringify(value),"utf8");
const batchReadError=(relativePath,code)=>({relativePath,ok:false,error:{code}});
const readErrorCode=error=>typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_read_failed";

// The verified first-party artifact supplies the existing workspace service.
// Core remains the sole authority for Git and filesystem operations; the host
// remains the single durable session writer. Arbitrary terminal jobs reserve
// an agent-wide effect claim in addition to their bound Git/artifact workspace.
export async function createRemoteWorkspaceBroker({host,artifact,git,roots,scheduler,files,terminalEnabled=false,legacyBusy=()=>false,recoveryDirectory,onJobChanged}){
  const scopedEdits=artifact.capabilities.includes("full.workspace.edit")&&host.operations.includes(EDIT_BROKER_OPERATION)&&typeof files?.editMany==="function";
  let scopedWriteStarts=0;
  const verification=artifact.capabilities.includes("full.verification")&&["full.verification.plan","full.verification.record",VERIFICATION_ASSESS_OPERATION].every(op=>host.operations.includes(op));
  const intelligence=artifact.capabilities.includes("full.intelligence")&&host.operations.includes(INTELLIGENCE_BROKER_OPERATION);
  const intelligenceBatch=intelligence&&artifact.capabilities.includes("full.intelligence.batch");
  const taskContext=intelligence&&artifact.capabilities.includes("full.intelligence.task-context");
  const taskContextExpand=taskContext&&artifact.capabilities.includes("full.intelligence.task-context.expand");
  const readBatchEnabled=artifact.capabilities.includes("full.workspace.read-batch");
  const isolation=terminalEnabled===true&&artifact.capabilities.includes("full.workspace.isolated")&&host.operations.includes(ISOLATION_BROKER_OPERATION)&&["planOwned","assertOwnedFresh","provisionOwned","inspectOwned"].every(key=>typeof git?.[key]==="function");
  const artifacts=artifact.capabilities.includes("full.workspace.artifacts")&&host.operations.includes(ARTIFACT_BROKER_OPERATION);
  const sharedGit=["planShared","inspectShared"].every(key=>typeof git?.[key]==="function");
  require(typeof roots==="function"&&scheduler?.fullAdmission,"full_capability_unavailable");
  const moduleUrl=pathToFileURL(path.resolve(path.dirname(artifact.executablePath),"../workspaces/service.mjs")).href;
  const {createWorkspaceService,ArtifactWorkspaces}=await import(moduleUrl);
  require(!artifacts||typeof ArtifactWorkspaces==="function","full_capability_unavailable");
  const checkTarget=async target=>{
    for(const allowed of roots()){
      try{if(within(await fs.realpath(allowed),target))return true;}catch{}
    }
    return false;
  };
  const canonicalKey=target=>canonicalFileResource(target,{checkTarget});
  const validatePlan=binding=>{require(binding.rootRef.length<=512&&binding.primaryRootRef.length<=512,"full_invalid_resource_path");return binding;};
  function artifactProvider(root){
    require(artifacts&&typeof root==="string"&&path.isAbsolute(root),"full_capability_unavailable");
    const provider=new ArtifactWorkspaces({root,checkTarget});
    const authorizeRoot=async()=>{
      const stat=await fs.lstat(root),canonical=await fs.realpath(root);
      require(stat.isDirectory()&&!stat.isSymbolicLink()&&samePath(root,canonical),"full_artifact_path_alias");
      require(await checkTarget(canonical),"full_unauthorized");
      // Explicit artifact roots cannot adopt/nest inside any managed task.
      // Check parent markers too, including a caller-supplied root below one.
      const parts=canonical.split(path.sep).map(part=>part.toLowerCase());
      require(!parts.some((part,index)=>part===".workspace"&&parts[index+1]==="worktrees"&&/^full-ws-[a-f0-9]{32}$/.test(parts[index+2]??"")),"full_artifact_root_owned");
      for(let current=canonical;;current=path.dirname(current)){
        let marker;
        try{marker=await fs.lstat(path.join(current,".relay-workspace-owner.json"));}
        catch(error){if(error.code!=="ENOENT")throw error;}
        require(!marker,"full_artifact_root_owned");
        if(path.dirname(current)===current)break;
      }
    };
    return {
      async plan(workspaceId){await authorizeRoot();return validatePlan(await provider.plan(workspaceId));},
      async assertFresh(binding){await authorizeRoot();return provider.assertFresh(binding);},
      async provision(binding){await authorizeRoot();return provider.provision(binding);}
    };
  }
  const planGit={
    ...(isolation?{
      async planOwned(repoPath,options){require(path.isAbsolute(repoPath),"full_invalid_resource_path");return validatePlan(await git.planOwned(repoPath,options));},
      assertOwnedFresh:binding=>git.assertOwnedFresh(binding),
      provisionOwned:binding=>git.provisionOwned(binding)
    }:{}),
    async planShared(repoPath,options){
      require(path.isAbsolute(repoPath)&&(!options.sharedPath||path.isAbsolute(options.sharedPath)),"full_invalid_resource_path");
      const binding=await git.planShared(repoPath,options);
      // Managed isolated worktrees can only be resumed by their owning task.
      const managed=path.join(binding.primaryRootRef,".workspace","worktrees");
      require(!within(managed,binding.rootRef),"full_workspace_mode_conflict");
      return validatePlan(binding);
    },
    inspectShared:binding=>git.inspectShared(binding)
  };
  async function snapshotFor(invocation,parsed){
    const view=await host.request(parsed.operation==="full.workspace.edit"?EDIT_BROKER_OPERATION:"full.internal.workspace.snapshot",{invocation},{taskSessionId:parsed.input.taskSessionId,timeoutMs:10000});
    require(!view.workspace||safeBinding(view.workspace,isolation,artifacts),"full_capability_unavailable");
    return view;
  }
  async function verifyWorkspace(binding){
    require(binding?.state==="ready"&&["git","artifact"].includes(binding.workspaceKind),"full_workspace_not_ready");
    if(binding.workspaceKind==="artifact")await artifactProvider(binding.primaryRootRef).provision(binding);
    else{
      require(binding.mode==="isolated"?isolation:sharedGit,"full_capability_unavailable");
      if(binding.mode==="isolated")await git.inspectOwned(binding);else await git.inspectShared(binding);
    }
    const root=await fs.realpath(binding.rootRef);
    require(samePath(root,binding.rootRef)&&await checkTarget(root),"full_unauthorized");
    return root;
  }
  if(host.operations.includes(RESOURCE_HEALTH_OPERATION)){
    const health=await host.request(RESOURCE_HEALTH_OPERATION);
    require(Number.isSafeInteger(health?.unresolved)&&health.unresolved>=0,"full_recovery_state_unknown");
    scheduler.fullAdmission.setRecoveryBlocked(health.unresolved>0);
  }
  const jobs=await createRemoteJobBroker({host,artifact,scheduler,terminalEnabled,legacyBusy,recoveryDirectory,onJobChanged,
    workspaceFor:async(invocation,parsed)=>(await snapshotFor(invocation,parsed)).workspace,verifyWorkspace,canonicalKey});
  async function readObservedFile(root,binding,relativePath){
    const requested=path.join(root,...relativePath.split("/"));
    const target=await fs.realpath(requested);
    require(within(root,target)&&samePath(requested,target)&&await checkTarget(target),"full_unauthorized");
    const initial=await fs.lstat(target,{bigint:true});
    require(initial.isFile()&&!initial.isSymbolicLink(),"full_invalid_resource_path");
    require(initial.size<=BigInt(MAX_READ_BYTES),"full_read_too_large");
    const handle=await fs.open(target,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const same=(left,right)=>left.dev===right.dev&&left.ino===right.ino&&left.size===right.size&&left.mtimeNs===right.mtimeNs&&left.ctimeNs===right.ctimeNs;
      const before=await handle.stat({bigint:true});
      require(before.isFile()&&same(initial,before),"full_workspace_changed");
      // Bounded allocation even if an unscoped writer expands the file.
      const buffer=Buffer.alloc(MAX_READ_BYTES+1);
      let used=0;
      while(used<buffer.length){
        const {bytesRead}=await handle.read(buffer,used,buffer.length-used,used);
        if(!bytesRead)break;
        used+=bytesRead;
      }
      const after=await handle.stat({bigint:true});
      require(used<=MAX_READ_BYTES,"full_read_too_large");
      require(same(before,after)&&BigInt(used)===after.size&&samePath(await fs.realpath(requested),target)&&same(after,await fs.lstat(target,{bigint:true})),"full_workspace_changed");
      const bytes=buffer.subarray(0,used);
      let content;try{content=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{throw new FullContractError("full_read_not_text");}
      require(!content.includes("\u0000"),"full_read_not_text");
      return {workspaceId:binding.workspaceId,relativePath,content,bytes:used,fingerprint:"sha256:"+createHash("sha256").update(bytes).digest("hex"),coverage:"partial",provenance:"core-observed-file-read",readOnly:true};
    }finally{await handle.close();}
  }
  async function readBatch(root,binding,paths,base={}){
    // One scoped read admission. All started operations settle before
    // releasing the lease, and every omitted/failed file is explicit.
    const reads=await Promise.allSettled(paths.map(relativePath=>readObservedFile(root,binding,relativePath)));
    const response={...base,reads:paths.map(relativePath=>batchReadError(relativePath,"full_response_too_large")),batchComplete:base.batchComplete??true};
    for(let i=0;i<reads.length;i++){
      const read=reads[i],relativePath=paths[i];
      response.reads[i]=read.status==="fulfilled"?{ok:true,...read.value}:batchReadError(relativePath,readErrorCode(read.reason));
      if(encodedSize(response)>MAX_BATCH_RESPONSE){
        response.reads[i]=batchReadError(relativePath,"full_response_too_large");
        response.truncated=true;response.coverage="partial";
      }
      if(!response.reads[i].ok)response.batchComplete=false;
    }
    require(encodedSize(response)<=MAX_BATCH_RESPONSE,"full_response_too_large");
    return response;
  }
  const dispatchOperation=async (invocation,parsed)=>{
    if(REMOTE_JOB_OPERATIONS.includes(parsed.operation)){
      require(jobs,"full_capability_unavailable");
      return jobs.dispatch(invocation,parsed);
    }
    const {principal,input,operation}=parsed;
    const batch=operation==="full.intelligence.refresh"&&(input.queries!==undefined||input.readPaths!==undefined);
    require(!batch||intelligenceBatch,"full_capability_unavailable");
    require(input.taskContext===undefined||taskContext,"full_capability_unavailable");
    require(input.taskContext?.detail===undefined||taskContextExpand,"full_capability_unavailable");
    require(input.relativePaths===undefined||readBatchEnabled,"full_capability_unavailable");
    const taskSessionId=input.taskSessionId;
    const request=(name,fields={})=>host.request(name,{invocation,...fields},{taskSessionId,timeoutMs:10000});
    const snapshot=()=>snapshotFor(invocation,parsed);
    const store={
      snapshot,
      setWorkspace:({expectedRevision,binding})=>request(binding.workspaceKind==="artifact"?ARTIFACT_BROKER_OPERATION:binding.mode==="isolated"?ISOLATION_BROKER_OPERATION:"full.internal.workspace.set",{expectedRevision,binding})
    };
    const attemptId=randomUUID();
    const admission=(options,work)=>scheduler.runFull("fs.read",work,{...options,claims:[{key:AGENT_EFFECT_KEY,mode:"read"},...options.claims]});
    if(operation==="full.workspace.ensure"){
      require(input.kind!=="git"||(input.mode==="isolated"?isolation:sharedGit),"full_capability_unavailable");
      require(input.kind!=="artifact"||artifacts,"full_capability_unavailable");
      const provisions=input.kind==="artifact"||input.kind==="git"&&input.mode==="isolated";
      const service=createWorkspaceService({store,git:planGit,...(input.kind==="artifact"?{artifacts:artifactProvider(input.artifactRoot)}:{}),canonicalKey,
        admit:(options,work)=>admission(options,async(...args)=>{if(provisions)require(!legacyBusy(),"full_legacy_effect_active");return work(...args);}),ownerEpoch:host.ownerEpoch});
      const result=await service.ensure({...input,principal,attemptId});
      return {...result,binding:visibleBinding(result.binding),readOnly:!scopedEdits||!["git","artifact"].includes(result.binding.workspaceKind)};
    }
    const isIntelligence=REMOTE_INTELLIGENCE_OPERATIONS.includes(operation),isEdit=operation==="full.workspace.edit",isAssess=operation==="full.verification.assess";
    require(operation==="full.workspace.read"||isEdit&&scopedEdits||isIntelligence&&intelligence||isAssess&&verification,"full_capability_unavailable");
    const {workspace:binding}=await snapshot();
    require(binding?.state==="ready","full_workspace_not_ready");
    const code=binding.workspaceKind==="git",ownedArtifact=artifacts&&binding.workspaceKind==="artifact";
    const contextOnly=isIntelligence&&["full.intelligence.context","full.intelligence.acknowledge"].includes(operation);
    require(code||ownedArtifact||contextOnly,"full_workspace_not_ready");
    require(!isIntelligence||code||contextOnly,"full_capability_unavailable");
    require(!isAssess||code,"full_verification_code_workspace_required");
    const needsFiles=code||ownedArtifact&&!contextOnly;
    const mode=isEdit?"write":"read";
    const claims=[{key:"workspace:"+binding.workspaceId,mode}];
    // The same root needs only one pre-admission observation. Distinct roots
    // are resolved concurrently; effect-time checks below still run fresh.
    const targets=[...new Set([...(code?[binding.primaryRootRef]:[]),...(needsFiles?[binding.rootRef]:[])])];
    const results=await Promise.allSettled(targets.map(target=>canonicalFileResource(target,{checkTarget,requireExistingCanonical:true})));
    const failure=results.find(result=>result.status==="rejected");
    if(failure)throw failure.reason;
    const keys=new Map(targets.map((target,i)=>[target,results[i].value]));
    if(code)claims.push({key:"git:"+keys.get(binding.primaryRootRef),mode:"read"});
    if(needsFiles)claims.push({key:keys.get(binding.rootRef),mode});
    return admission({owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:host.ownerEpoch,attemptId,claims,priority:operation==="full.intelligence.refresh"&&input.taskContext===undefined?"background":"task",dependenciesReady:true},async(_meta,lease)=>{
      const {workspace:current}=await snapshot();
      require(current?.state==="ready"&&["workspaceId","workspaceKind","mode","rootRef","primaryRootRef","branch","baseCommit"].every(key=>current[key]===binding[key]),"full_workspace_conflict");
      const root=needsFiles?await verifyWorkspace(current):null;
      if(isEdit){
        require(!legacyBusy(),"full_legacy_effect_active");
        const operations=input.operations.map(({relativePath,...op})=>({...op,path:relativePath}));
        const result=await files.editMany(operations,root,{strictPaths:true});
        return {...result,workspaceId:current.workspaceId,provenance:"core-scoped-file-edit",requiresIntelligenceRefresh:code&&result.succeeded>0,atomicity:"per-file"};
      }
      if(isIntelligence||isAssess){
        let result;
        try{result=await host.request(isAssess?VERIFICATION_ASSESS_OPERATION:INTELLIGENCE_BROKER_OPERATION,{invocation,workspaceId:current.workspaceId,verifiedRoot:root,...(isAssess?{environment:verificationEnvironment(artifact.artifactId)}:{})},{taskSessionId,timeoutMs:12000,waitForSettlement:true});}
        catch(error){
          if(error.code==="full_settlement_unknown"){
            lease.quarantine();
            // Only this read/index/assessment request runs in the host. A
            // confirmed exit fences its sole writer; never apply to Core
            // file edits or retained native-process reservations.
            void host.exited.then(proof=>{if(proof?.confirmed&&proof.ownerEpoch===host.ownerEpoch)lease.confirmRequestOwnerStopped({ownerEpoch:host.ownerEpoch,confirmed:true});}).catch(()=>{});
            // A timed-out host must not hold an unknown request forever.
            // The supervisor can restart it after actual process exit.
            void host.dispose().catch(()=>{});
          }
          throw error;
        }
        if(!batch||!input.readPaths)return result;
        return readBatch(root,current,input.readPaths,result);
      }
      return input.relativePaths?readBatch(root,current,input.relativePaths,{workspaceId:current.workspaceId,readOnly:true}):readObservedFile(root,current,input.relativePath);
    });
  };
  async function presentationChanges(invocation,parsed,input,signal,redact){
    require(parsed.operation==="full.session.snapshot"&&parsed.input.taskSessionId===input.taskSessionId,"full_unauthorized");
    require(input.relativePath===undefined||presentationChangePath(input.relativePath),"full_invalid_presentation_input");
    const checkCancelled=()=>require(!signal?.aborted,"full_cancelled_before_start");
    const taskSessionId=parsed.input.taskSessionId,principal=parsed.principal;
    const snapshot=()=>host.request(PRESENTATION_WORKSPACE_OPERATION,{invocation},{taskSessionId,timeoutMs:10000,signal});
    checkCancelled();
    const {workspace:binding}=await snapshot();
    checkCancelled();
    const unavailable=reason=>({taskSessionId,workspaceId:binding?.workspaceId??null,source:"git-working-tree",observedAt:new Date().toISOString(),readOnly:true,state:"unavailable",reason,truncated:false,
      ...(input.relativePath!==undefined?{relativePath:input.relativePath,text:"",additions:null,deletions:null,binary:false}:{files:[]})});
    if(!binding||binding.workspaceKind!=="git"||binding.state!=="ready")return unavailable("This session has no ready Git workspace.");
    require(safeBinding(binding,isolation,artifacts),"full_capability_unavailable");
    const targets=[...new Set([binding.primaryRootRef,binding.rootRef])];
    const observations=await Promise.allSettled(targets.map(target=>canonicalFileResource(target,{checkTarget,requireExistingCanonical:true})));
    const failed=observations.find(result=>result.status==="rejected");if(failed)throw failed.reason;
    const keys=new Map(targets.map((target,index)=>[target,observations[index].value]));
    checkCancelled();
    const claims=[{key:AGENT_EFFECT_KEY,mode:"read"},{key:"workspace:"+binding.workspaceId,mode:"read"},
      {key:"git:"+keys.get(binding.primaryRootRef),mode:"read"},{key:keys.get(binding.rootRef),mode:"read"}];
    // A monitor must not wait behind a retained job lease. Keep the same
    // read claims, but bound interactive waiting and withdraw on disposal.
    try{
      return await scheduler.runFull("fs.read",async()=>{
        checkCancelled();
        const {workspace:current}=await snapshot();
        require(current?.state==="ready"&&["workspaceId","workspaceKind","mode","rootRef","primaryRootRef","branch","baseCommit"].every(key=>current[key]===binding[key]),"full_workspace_conflict");
        const root=await verifyWorkspace(current);
        checkCancelled();
        return readPresentationChanges({root,taskSessionId,workspaceId:current.workspaceId,relativePath:input.relativePath,checkTarget,signal,redact});
      },{owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:host.ownerEpoch,attemptId:randomUUID(),claims,priority:"background",dependenciesReady:true,queueTimeoutMs:250,signal});
    }catch(error){
      checkCancelled();
      if(error?.code==="queue_timeout")return unavailable("Workspace is busy. Refresh Changes after the running operation finishes.");
      throw error;
    }
  }
  async function dispatch(invocation,parsed){
    const protectsFiles=parsed.operation==="full.workspace.edit"||parsed.operation==="full.workspace.ensure"&&(parsed.input.kind==="artifact"||parsed.input.kind==="git"&&parsed.input.mode==="isolated");
    if(!protectsFiles)return dispatchOperation(invocation,parsed);
    scopedWriteStarts++;
    try{return await dispatchOperation(invocation,parsed);}finally{scopedWriteStarts--;}
  }
  return Object.freeze({dispatch,presentationChanges:host.operations.includes(PRESENTATION_WORKSPACE_OPERATION)?presentationChanges:null,assertSessionIdle:owner=>jobs?.assertSessionIdle(owner),forgetSession:owner=>jobs?.forgetSession(owner),close:()=>jobs?.close()??true,blocksLegacyEffects:()=>scheduler.fullAdmission.recoveryBlocked||scopedWriteStarts>0||!!jobs?.blocksLegacyEffects(),capabilities:["full.workspace.readonly",...(readBatchEnabled?["full.workspace.read-batch"]:[]),...(isolation?["full.workspace.isolated"]:[]),...(artifacts?["full.workspace.artifacts"]:[]),...(scopedEdits?["full.workspace.edit"]:[]),...(intelligence?["full.intelligence",...(intelligenceBatch?["full.intelligence.batch"]:[]),...(taskContext?["full.intelligence.task-context",...(sharedGit?["full.coding.prepare"]:[]),...(taskContextExpand?["full.intelligence.task-context.expand"]:[])]:[])]:[]),...(verification?["full.verification"]:[]),...(jobs?["full.jobs",...(jobs.recoveryEnabled?["full.jobs.recovery"]:[]),...(jobs.waitEnabled?["full.jobs.wait"]:[])]:[])]});
}
