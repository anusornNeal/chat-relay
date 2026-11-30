import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {canonicalFileResource} from "./full-resources.mjs";
import {ISOLATION_BROKER_OPERATION,INTELLIGENCE_BROKER_OPERATION,REMOTE_INTELLIGENCE_OPERATIONS,REMOTE_JOB_OPERATIONS,RESOURCE_HEALTH_OPERATION,EDIT_BROKER_OPERATION,VERIFICATION_ASSESS_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {createRemoteJobBroker,AGENT_EFFECT_KEY} from "./full-job-broker.mjs";
import {verificationEnvironment} from "./full-native-job.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const within=(root,target)=>{
  const relative=path.relative(root,target);
  return relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep));
};
const samePath=(a,b)=>path.relative(a,b)==="";
const visibleBinding=({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit})=>({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit});
const safeBinding=(b,isolation)=>b&&(["research","desktop","read-only"].includes(b.workspaceKind)&&b.mode==="none"||b.workspaceKind==="git"&&(["main","shared"].includes(b.mode)||isolation&&b.mode==="isolated"));
const MAX_READ_BYTES=8192;

// The verified first-party artifact supplies the existing workspace service.
// Core remains the sole authority for Git and filesystem operations; the host
// remains the single durable session writer. Arbitrary terminal jobs reserve
// an agent-wide effect claim in addition to their bound Git workspace.
export async function createRemoteWorkspaceBroker({host,artifact,git,roots,scheduler,files,terminalEnabled=false,legacyBusy=()=>false}){
  const scopedEdits=artifact.capabilities.includes("full.workspace.edit")&&host.operations.includes(EDIT_BROKER_OPERATION)&&typeof files?.editMany==="function";
  let scopedWriteStarts=0;
  const verification=artifact.capabilities.includes("full.verification")&&["full.verification.plan","full.verification.record",VERIFICATION_ASSESS_OPERATION].every(op=>host.operations.includes(op));
  const intelligence=artifact.capabilities.includes("full.intelligence")&&host.operations.includes(INTELLIGENCE_BROKER_OPERATION);
  const isolation=terminalEnabled===true&&artifact.capabilities.includes("full.workspace.isolated")&&host.operations.includes(ISOLATION_BROKER_OPERATION)&&["planOwned","assertOwnedFresh","provisionOwned","inspectOwned"].every(key=>typeof git?.[key]==="function");
  require(typeof git?.planShared==="function"&&typeof roots==="function"&&scheduler?.fullAdmission,"full_capability_unavailable");
  const moduleUrl=pathToFileURL(path.resolve(path.dirname(artifact.executablePath),"../workspaces/service.mjs")).href;
  const {createWorkspaceService}=await import(moduleUrl);
  const checkTarget=async target=>{
    for(const allowed of roots()){
      try{if(within(await fs.realpath(allowed),target))return true;}catch{}
    }
    return false;
  };
  const canonicalKey=target=>canonicalFileResource(target,{checkTarget});
  const validatePlan=binding=>{require(binding.rootRef.length<=512&&binding.primaryRootRef.length<=512,"full_invalid_resource_path");return binding;};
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
    require(!view.workspace||safeBinding(view.workspace,isolation),"full_capability_unavailable");
    return view;
  }
  async function verifyWorkspace(binding){
    require(binding?.state==="ready"&&binding.workspaceKind==="git","full_workspace_not_ready");
    if(binding.mode==="isolated")await git.inspectOwned(binding);else await git.inspectShared(binding);
    const root=await fs.realpath(binding.rootRef);
    require(samePath(root,binding.rootRef)&&await checkTarget(root),"full_unauthorized");
    return root;
  }
  if(host.operations.includes(RESOURCE_HEALTH_OPERATION)){
    const health=await host.request(RESOURCE_HEALTH_OPERATION);
    require(Number.isSafeInteger(health?.unresolved)&&health.unresolved>=0,"full_recovery_state_unknown");
    scheduler.fullAdmission.setRecoveryBlocked(health.unresolved>0);
  }
  const jobs=await createRemoteJobBroker({host,artifact,scheduler,terminalEnabled,legacyBusy,
    workspaceFor:async(invocation,parsed)=>(await snapshotFor(invocation,parsed)).workspace,verifyWorkspace,canonicalKey});
  const dispatchOperation=async (invocation,parsed)=>{
    if(REMOTE_JOB_OPERATIONS.includes(parsed.operation)){
      require(jobs,"full_capability_unavailable");
      return jobs.dispatch(invocation,parsed);
    }
    const {principal,input,operation}=parsed;
    const taskSessionId=input.taskSessionId;
    const request=(name,fields={})=>host.request(name,{invocation,...fields},{taskSessionId,timeoutMs:10000});
    const snapshot=()=>snapshotFor(invocation,parsed);
    const store={
      snapshot,
      setWorkspace:({expectedRevision,binding})=>request(binding.mode==="isolated"?ISOLATION_BROKER_OPERATION:"full.internal.workspace.set",{expectedRevision,binding})
    };
    const attemptId=randomUUID();
    const admission=(options,work)=>scheduler.runFull("fs.read",work,{...options,claims:[{key:AGENT_EFFECT_KEY,mode:"read"},...options.claims]});
    if(operation==="full.workspace.ensure"){
      require(input.mode!=="isolated"||isolation,"full_capability_unavailable");
      const service=createWorkspaceService({store,git:planGit,canonicalKey,admit:admission,ownerEpoch:host.ownerEpoch});
      const result=await service.ensure({...input,principal,attemptId});
      return {...result,binding:visibleBinding(result.binding),readOnly:!scopedEdits||result.binding.workspaceKind!=="git"};
    }
    const isIntelligence=REMOTE_INTELLIGENCE_OPERATIONS.includes(operation),isEdit=operation==="full.workspace.edit",isAssess=operation==="full.verification.assess";
    require(operation==="full.workspace.read"||isEdit&&scopedEdits||isIntelligence&&intelligence||isAssess&&verification,"full_capability_unavailable");
    const {workspace:binding}=await snapshot();
    require(binding?.state==="ready","full_workspace_not_ready");
    const code=binding.workspaceKind==="git";
    require(code||isIntelligence&&["full.intelligence.context","full.intelligence.acknowledge"].includes(operation),"full_workspace_not_ready");
    const mode=isEdit?"write":"read";
    const claims=[{key:"workspace:"+binding.workspaceId,mode}];
    if(code)claims.push({key:"git:"+await canonicalKey(binding.primaryRootRef),mode:"read"},{key:await canonicalKey(binding.rootRef),mode});
    return admission({owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:host.ownerEpoch,attemptId,claims,priority:operation==="full.intelligence.refresh"?"background":"task",dependenciesReady:true},async(_meta,lease)=>{
      const {workspace:current}=await snapshot();
      require(current?.workspaceId===binding.workspaceId&&current.state==="ready"&&current.rootRef===binding.rootRef,"full_workspace_conflict");
      const root=code?await verifyWorkspace(current):null;
      if(isEdit){
        require(!legacyBusy(),"full_legacy_effect_active");
        const operations=input.operations.map(({relativePath,...op})=>({...op,path:relativePath}));
        const result=await files.editMany(operations,root,{strictPaths:true});
        return {...result,workspaceId:current.workspaceId,provenance:"core-scoped-file-edit",requiresIntelligenceRefresh:result.succeeded>0,atomicity:"per-file"};
      }
      if(isIntelligence||isAssess){
        try{return await host.request(isAssess?VERIFICATION_ASSESS_OPERATION:INTELLIGENCE_BROKER_OPERATION,{invocation,workspaceId:current.workspaceId,verifiedRoot:root,...(isAssess?{environment:verificationEnvironment(artifact.artifactId)}:{})},{taskSessionId,timeoutMs:12000,waitForSettlement:true});}
        catch(error){if(error.code==="full_settlement_unknown")lease.quarantine();throw error;}
      }
      const requested=path.join(root,...input.relativePath.split("/"));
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
        return {workspaceId:binding.workspaceId,relativePath:input.relativePath,content,bytes:used,fingerprint:"sha256:"+createHash("sha256").update(bytes).digest("hex"),coverage:"partial",provenance:"core-observed-file-read",readOnly:true};
      }finally{await handle.close();}
    });
  };
  async function dispatch(invocation,parsed){
    if(parsed.operation!=="full.workspace.edit")return dispatchOperation(invocation,parsed);
    scopedWriteStarts++;
    try{return await dispatchOperation(invocation,parsed);}finally{scopedWriteStarts--;}
  }
  return Object.freeze({dispatch,close:()=>jobs?.close()??true,blocksLegacyEffects:()=>scheduler.fullAdmission.recoveryBlocked||scopedWriteStarts>0||!!jobs?.blocksLegacyEffects(),capabilities:["full.workspace.readonly",...(isolation?["full.workspace.isolated"]:[]),...(scopedEdits?["full.workspace.edit"]:[]),...(intelligence?["full.intelligence"]:[]),...(verification?["full.verification"]:[]),...(jobs?["full.jobs"]:[])]});
}
