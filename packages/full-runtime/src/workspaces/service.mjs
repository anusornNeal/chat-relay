import fs from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";

const err=code=>Object.assign(new Error(code),{code});
const workspaceIdFor=(principal,sessionId)=>"ws-"+createHash("sha256").update(JSON.stringify([principal.accountId,principal.agentId,sessionId])).digest("hex").slice(0,32);
const samePath=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b));
async function exists(file){try{return await fs.lstat(file);}catch(error){if(error.code==="ENOENT")return null;throw error;}}

export class ArtifactWorkspaces {
  constructor({root,checkTarget}){
    if(typeof root!=="string"||!path.isAbsolute(root)||typeof checkTarget!=="function")throw err("full_artifact_root_required");
    this.root=root;this.checkTarget=checkTarget;
  }
  async plan(workspaceId){
    if(!/^ws-[a-f0-9]{32}$/.test(workspaceId))throw err("full_invalid_workspace_id");
    const stat=await fs.lstat(this.root);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw err("full_artifact_path_alias");
    const root=await fs.realpath(this.root),target=path.join(root,workspaceId);
    if(await this.checkTarget(target)!==true)throw err("full_unauthorized");
    return {rootRef:target,primaryRootRef:root};
  }
  async assertFresh(binding){
    const expected=await this.plan(binding.workspaceId);
    if(!samePath(expected.rootRef,binding.rootRef)||await exists(expected.rootRef))throw err("full_artifact_already_exists");
  }
  async provision(binding){
    const expected=await this.plan(binding.workspaceId);
    if(!samePath(expected.rootRef,binding.rootRef)||!samePath(expected.primaryRootRef,binding.primaryRootRef))throw err("full_artifact_intent_mismatch");
    const marker=path.join(expected.rootRef,".relay-workspace-owner.json");
    const stat=await exists(expected.rootRef);
    if(stat){
      if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await fs.realpath(expected.rootRef),expected.rootRef))throw err("full_artifact_path_alias");
      const markerStat=await exists(marker);
      if(!markerStat?.isFile()||markerStat.isSymbolicLink()||markerStat.size>2048)throw err("full_artifact_reconciliation_required");
      const owner=JSON.parse(await fs.readFile(marker,"utf8"));
      if(owner.workspaceId!==binding.workspaceId||owner.taskSessionId!==binding.taskSessionId)throw err("full_artifact_owner_mismatch");
      return {state:"ready",rootRef:expected.rootRef,resumed:true};
    }
    if(binding.state==="ready")throw err("full_workspace_missing");
    await fs.mkdir(expected.rootRef);
    // A crash before this exclusive marker write leaves an ambiguous directory.
    // Never claim or recursively delete it automatically.
    await fs.writeFile(marker,JSON.stringify({workspaceId:binding.workspaceId,taskSessionId:binding.taskSessionId}),{flag:"wx",mode:0o600});
    return {state:"ready",rootRef:expected.rootRef,resumed:false};
  }
}

/**
 * One durable binding per task in the session repository. Git/fs effects
 * execute outside DB transactions through the injected trusted Core admission.
 * No cloud/Flowly dependency. This is not a second resource scheduler.
 */
export function createWorkspaceService({store,git,artifacts,admit,admitMaintenance,canonicalKey,ownerEpoch}){
  if(!store||typeof admit!=="function"||typeof canonicalKey!=="function")throw err("full_workspace_provider_required");
  const snapshot=(principal,taskSessionId)=>store.snapshot({principal,taskSessionId,consumerId:"workspace-provider"});
  const persist=(principal,taskSessionId,expectedRevision,binding)=>store.setWorkspace({principal,taskSessionId,expectedRevision,binding});
  const scope=binding=>binding.mode==="main"||binding.mode==="shared"?"workspace-wide":binding.mode==="isolated"?"isolated":"no-worktree";
  async function claimsFor(binding){
    const claims=[{key:"workspace:"+binding.workspaceId,mode:"exclusive"}];
    if(binding.primaryRootRef){
      const key=await canonicalKey(binding.primaryRootRef);
      if(binding.workspaceKind==="git")claims.push({key:"git:"+key,mode:"exclusive"});
    }
    if(binding.rootRef)claims.push({key:await canonicalKey(binding.rootRef),mode:"write"});
    return claims;
  }
  const withAdmission=(principal,taskSessionId,attemptId,claims,work)=>admit({
    owner:{accountId:principal.accountId,agentId:principal.agentId,taskSessionId},ownerEpoch,attemptId,claims,priority:"task",dependenciesReady:true
  },work);

  async function ensure({principal,taskSessionId,attemptId,kind,mode,repoPath,baseRef,sharedPath,expectedBranch,expectedHead}){
    const expected={expectedBranch,expectedHead};
    if((kind===undefined||kind==="git")&&repoPath!==undefined&&mode===undefined){
      mode="shared";sharedPath=sharedPath??repoPath;
    }
    const initial=await snapshot(principal,taskSessionId);
    const workspaceId=workspaceIdFor(principal,taskSessionId);
    if(initial.workspace){
      if(mode!==undefined&&mode!==initial.workspace.mode)throw err("full_workspace_mode_conflict");
      if(kind!==undefined&&kind!==initial.workspace.workspaceKind)throw err("full_workspace_kind_conflict");
      if(repoPath!==undefined){
        if(initial.workspace.workspaceKind!=="git"||!git)throw err("full_workspace_intent_mismatch");
        const supplied=initial.workspace.mode==="isolated"
          ?await git.planOwned(repoPath,{workspaceId,baseRef:baseRef??initial.workspace.baseCommit})
          :await git.planShared(repoPath,{mode:initial.workspace.mode,sharedPath:sharedPath??initial.workspace.rootRef,...expected});
        if(!samePath(supplied.primaryRootRef,initial.workspace.primaryRootRef)||
            !samePath(supplied.rootRef,initial.workspace.rootRef)||supplied.branch!==initial.workspace.branch||
            (initial.workspace.mode==="isolated"&&supplied.baseCommit!==initial.workspace.baseCommit))
          throw err("full_workspace_intent_mismatch");
      }
      if(sharedPath!==undefined&&!samePath(sharedPath,initial.workspace.rootRef))throw err("full_workspace_intent_mismatch");
      return resume({principal,taskSessionId,attemptId,...expected});
    }
    kind=kind??"git";
    let binding;
    if(kind==="git"){
      if(mode===undefined){mode="shared";sharedPath=sharedPath??repoPath;}
      if(!["isolated","shared","main"].includes(mode))throw err("full_invalid_workspace_mode");
      if(!git)throw err("full_git_provider_required");
      const plan=mode==="isolated"?await git.planOwned(repoPath,{workspaceId,baseRef}):await git.planShared(repoPath,{mode,sharedPath,...expected});
      binding={workspaceId,taskSessionId,mode,workspaceKind:"git",state:"pending",...plan};
    }else if(kind==="artifact"){
      if(mode!==undefined&&mode!=="isolated")throw err("full_invalid_workspace_mode");
      if(!artifacts)throw err("full_artifact_provider_required");
      binding={workspaceId,taskSessionId,mode:"isolated",workspaceKind:kind,state:"pending",...await artifacts.plan(workspaceId)};
    }else if(["research","desktop","read-only"].includes(kind)){
      if(mode!==undefined&&mode!=="none")throw err("full_invalid_workspace_mode");
      binding={workspaceId,taskSessionId,mode:"none",workspaceKind:kind,state:"ready"};
      // Read-only project authorization remains at each actual broker read.
      // Desktop resource is reserved for the action, not the idle session.
    }else throw err("full_invalid_workspace_kind");
    const claims=await claimsFor(binding);
    return withAdmission(principal,taskSessionId,attemptId,claims,async()=>{
      const current=await snapshot(principal,taskSessionId);
      if(current.workspace){
        if(current.workspace.mode!==binding.mode||current.workspace.workspaceKind!==binding.workspaceKind||
          (binding.rootRef&&!samePath(current.workspace.rootRef,binding.rootRef))||
          (binding.workspaceKind==="git"&&current.workspace.branch!==binding.branch)||
          (binding.mode==="isolated"&&binding.workspaceKind==="git"&&current.workspace.baseCommit!==binding.baseCommit))throw err("full_workspace_intent_mismatch");
        return provision(principal,taskSessionId,current,expected);
      }
      if(binding.mode==="isolated"&&kind==="git")await git.assertOwnedFresh(binding);
      if(kind==="artifact")await artifacts.assertFresh(binding);
      if(kind==="git"&&binding.mode!=="isolated")await git.inspectShared(binding,expected);
      const saved=await persist(principal,taskSessionId,current.session.revision,binding);
      // Do not start side effects until the exact intent is acknowledged.
      if(saved.acknowledged!==true)throw err("full_workspace_intent_unsaved");
      return provision(principal,taskSessionId,await snapshot(principal,taskSessionId),expected);
    });
  }

  async function provision(principal,taskSessionId,view,expected){
    const binding=view.workspace;
    if(!binding)throw err("full_workspace_intent_required");
    if(binding.mode==="none")return {binding,attribution:scope(binding)};
    let result;
    try{
      if(binding.workspaceKind==="git")result=binding.mode==="isolated"?await git.provisionOwned(binding):await git.inspectShared(binding,expected);
      else if(binding.workspaceKind==="artifact")result=await artifacts.provision(binding);
      else throw err("full_invalid_workspace_kind");
    }catch(error){
      // Preserve the exact pending intent; no fallback to main and no cleanup.
      // If CAS conflicts or disk is full, the old durable pending state remains.
      if(binding.state!=="ready"){
        try{await persist(principal,taskSessionId,view.session.revision,{...binding,state:"failed"});}catch{}
      }
      throw error;
    }
    if(binding.state!=="ready"){
      const saved=await persist(principal,taskSessionId,view.session.revision,{...binding,state:"ready"});
      if(saved.acknowledged!==true)throw err("full_workspace_binding_unsaved");
    }
    return {binding:{...binding,state:"ready"},attribution:scope(binding),resumed:result.resumed===true};
  }

  async function resume({principal,taskSessionId,attemptId,expectedBranch,expectedHead}){
    const initial=await snapshot(principal,taskSessionId),binding=initial.workspace;
    if(!binding)throw err("full_workspace_intent_required");
    const claims=await claimsFor(binding);
    return withAdmission(principal,taskSessionId,attemptId,claims,async()=>{
      const current=await snapshot(principal,taskSessionId);
      if(current.workspace?.workspaceId!==binding.workspaceId)throw err("full_workspace_intent_mismatch");
      return provision(principal,taskSessionId,current,{expectedBranch,expectedHead});
    });
  }

  async function cleanup({principal,taskSessionId,attemptId,confirmed}){
    if(confirmed!==true)throw err("full_workspace_cleanup_confirmation_required");
    const initial=await snapshot(principal,taskSessionId),binding=initial.workspace;
    if(!binding||binding.workspaceKind!=="git"||binding.mode!=="isolated")throw err("full_workspace_cleanup_blocked");
    const inactive=async()=>{
      const v=await snapshot(principal,taskSessionId);
      return ["completed","cancelled"].includes(v.session.status)&&v.jobSummary.unresolved===0&&v.claimSummary.unresolved===0&&v.workspace?.workspaceId===binding.workspaceId;
    };
    if(!await inactive())throw err("full_workspace_cleanup_blocked");
    // A closed task cannot accept new durable claims in the session store.
    // Cleanup therefore needs a separately authorized Core maintenance
    // admission owner, not a new claim attributed to the closed task.
    if(typeof admitMaintenance!=="function")throw err("full_workspace_maintenance_provider_required");
    return admitMaintenance({principal,protectedSessionId:taskSessionId,ownerEpoch,attemptId,
      claims:await claimsFor(binding),priority:"task",dependenciesReady:true},
      ()=>git.cleanupOwned(binding,{confirmed:true,checkInactive:inactive}));
  }
  return Object.freeze({ensure,resume,cleanup});
}
