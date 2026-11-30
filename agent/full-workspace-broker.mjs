import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {canonicalFileResource} from "./full-resources.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const within=(root,target)=>{
  const relative=path.relative(root,target);
  return relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep));
};
const samePath=(a,b)=>path.relative(a,b)==="";
const visibleBinding=({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit})=>({workspaceId,taskSessionId,mode,workspaceKind,state,branch,baseCommit});
const safeBinding=b=>b&&(["research","desktop","read-only"].includes(b.workspaceKind)&&b.mode==="none"||b.workspaceKind==="git"&&["main","shared"].includes(b.mode));
const MAX_READ_BYTES=8192;

// The verified first-party artifact supplies the existing workspace service.
// Core remains the sole authority for Git and filesystem operations; the host
// remains the single durable session writer. No scoped mutation or terminal
// capability is exposed until legacy effects share the same admission broker.
export async function createRemoteWorkspaceBroker({host,artifact,git,roots,scheduler}){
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
  const planGit={
    async planShared(repoPath,options){
      require(path.isAbsolute(repoPath)&&(!options.sharedPath||path.isAbsolute(options.sharedPath)),"full_invalid_resource_path");
      const binding=await git.planShared(repoPath,options);
      require(binding.rootRef.length<=512&&binding.primaryRootRef.length<=512,"full_invalid_resource_path");
      return binding;
    },
    inspectShared:binding=>git.inspectShared(binding)
  };
  return async (invocation,parsed)=>{
    const {principal,input,operation}=parsed;
    const taskSessionId=input.taskSessionId;
    const request=(name,fields={})=>host.request(name,{invocation,...fields},{taskSessionId,timeoutMs:10000});
    const snapshot=async()=>{
      const view=await request("full.internal.workspace.snapshot");
      require(!view.workspace||safeBinding(view.workspace),"full_capability_unavailable");
      return view;
    };
    const store={
      snapshot,
      setWorkspace:({expectedRevision,binding})=>request("full.internal.workspace.set",{expectedRevision,binding})
    };
    const attemptId=randomUUID();
    const admission=(options,work)=>scheduler.runFull("fs.read",work,options);
    if(operation==="full.workspace.ensure"){
      const service=createWorkspaceService({store,git:planGit,canonicalKey,admit:admission,ownerEpoch:host.ownerEpoch});
      const result=await service.ensure({...input,principal,attemptId});
      return {...result,binding:visibleBinding(result.binding),readOnly:true};
    }
    require(operation==="full.workspace.read","full_capability_unavailable");
    const {workspace:binding}=await snapshot();
    require(binding?.workspaceKind==="git"&&binding.state==="ready","full_workspace_not_ready");
    const claims=[{key:"workspace:"+binding.workspaceId,mode:"read"},{key:"git:"+await canonicalKey(binding.primaryRootRef),mode:"read"},{key:await canonicalKey(binding.rootRef),mode:"read"}];
    return admission({owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch:host.ownerEpoch,attemptId,claims,priority:"task",dependenciesReady:true},async()=>{
      const {workspace:current}=await snapshot();
      require(current?.workspaceId===binding.workspaceId&&current.state==="ready"&&current.rootRef===binding.rootRef,"full_workspace_conflict");
      await git.inspectShared(current);
      const root=await fs.realpath(current.rootRef);
      require(samePath(root,current.rootRef)&&await checkTarget(root),"full_unauthorized");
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
}
