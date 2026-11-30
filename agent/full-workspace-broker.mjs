import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {canonicalFileResource} from "./full-resources.mjs";
import {ISOLATION_BROKER_OPERATION,INTELLIGENCE_BROKER_OPERATION,REMOTE_INTELLIGENCE_OPERATIONS} from "../packages/full-contracts/remote-session.mjs";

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
// remains the single durable session writer. No scoped mutation or terminal
// capability is exposed until legacy effects share the same admission broker.
export async function createRemoteWorkspaceBroker({host,artifact,git,roots,scheduler,terminalEnabled=false}){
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
  const dispatch=async (invocation,parsed)=>{
    const {principal,input,operation}=parsed;
    const taskSessionId=input.taskSessionId;
    const request=(name,fields={})=>host.request(name,{invocation,...fields},{taskSessionId,timeoutMs:10000});
    const snapshot=async()=>{
      const view=await request("full.internal.workspace.snapshot");
      require(!view.workspace||safeBinding(view.workspace,isolation),"full_capability_unavailable");
      return view;
    };
    const store={
      snapshot,
      setWorkspace:({expectedRevision,binding})=>request(binding.mode==="isolated"?ISOLATION_BROKER_OPERATION:"full.internal.workspace.set",{expectedRevision,binding})
    };
    const attemptId=randomUUID();
    const admission=(options,work)=>scheduler.runFull("fs.read",work,options);
    if(operation==="full.workspace.ensure"){
      require(input.mode!=="isolated"||isolation,"full_capability_unavailable");
      const service=createWorkspaceService({store,git:planGit,canonicalKey,admit:admission,ownerEpoch:host.ownerEpoch});
      const result=await service.ensure({...input,principal,attemptId});
      return {...result,binding:visibleBinding(result.binding),readOnly:true};
    }
    const isIntelligence=REMOTE_INTELLIGENCE_OPERATIONS.includes(operation);
    require(operation==="full.workspace.read"||isIntelligence&&intelligence,"full_capability_unavailable");
    const {workspace:binding}=await snapshot();
    require(binding?.state==="ready","full_workspace_not_ready");
    const code=binding.workspaceKind==="git";
    require(code||isIntelligence&&["full.intelligence.context","full.intelligence.acknowledge"].includes(operation),"full_workspace_not_ready");
    const claims=[{key:"workspace:"+binding.workspaceId,mode:"read"}];
    if(code)claims.push({key:"git:"+await canonicalKey(binding.primaryRootRef),mode:"read"},{key:await canonicalKey(binding.rootRef),mode:"read"});
    return admission({owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:host.ownerEpoch,attemptId,claims,priority:operation==="full.intelligence.refresh"?"background":"task",dependenciesReady:true},async(_meta,lease)=>{
      const {workspace:current}=await snapshot();
      require(current?.workspaceId===binding.workspaceId&&current.state==="ready"&&current.rootRef===binding.rootRef,"full_workspace_conflict");
      let root=null;
      if(code){
        if(current.mode==="isolated")await git.inspectOwned(current);else await git.inspectShared(current);
        root=await fs.realpath(current.rootRef);
        require(samePath(root,current.rootRef)&&await checkTarget(root),"full_unauthorized");
      }
      if(isIntelligence){
        try{return await host.request(INTELLIGENCE_BROKER_OPERATION,{invocation,workspaceId:current.workspaceId,verifiedRoot:root},{taskSessionId,timeoutMs:12000,waitForSettlement:true});}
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
  return Object.freeze({dispatch,capabilities:["full.workspace.readonly",...(isolation?["full.workspace.isolated"]:[]),...(intelligence?["full.intelligence"]:[])]});
}
