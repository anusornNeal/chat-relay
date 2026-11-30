import { createGitFileSource } from "../intelligence/files/git-source.mjs";
import { createFileIndex } from "../intelligence/files/index.mjs";
import { createSymbolGraph } from "../intelligence/graph/index.mjs";
import { analyzeImpact } from "../intelligence/impact/index.mjs";
import { createTaskRuntime } from "../tasks/runtime.mjs";
import { createContextService } from "../context/index.mjs";
import { createVerificationService, assessVerification } from "../verification/index.mjs";

// Internal composition boundary. The authenticated host must supply principal,
// canonical path authorization, and a real Core admission adapter. No wire
// request or CLI argument may construct this authority directly.
export async function createLocalIntelligence({store,principal,taskSessionId,admit,checkTarget,checkPressure=()=>false,limits={},broker}={}){
  if(!store||!principal||!Array.isArray(principal.scopes)||typeof admit!=="function"||typeof checkTarget!=="function")throw Error("full_integration_trusted_provider_required");
  const identity=Object.freeze({accountId:principal.accountId,agentId:principal.agentId,scopes:Object.freeze([...principal.scopes])});
  const taskRuntime=createTaskRuntime({store});
  const initial=taskRuntime.read({principal:identity,taskSessionId});
  if(initial.workspace?.workspaceKind!=="git"||initial.workspace.state!=="ready"||!initial.workspace.rootRef)throw Error("full_integration_ready_git_binding_required");
  const projectId=typeof initial.session.projectKey==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(initial.session.projectKey)?initial.session.projectKey:initial.workspace.workspaceId;
  const scope=Object.freeze({...identity,projectId,workspaceId:initial.workspace.workspaceId});
  const binding=initial.workspace;
  const args={principal:scope,taskSessionId};
  let closed=false;
  function current(){
    if(closed)throw Error("full_integration_closed");
    const snap=taskRuntime.read(args);
    if(snap.workspace?.workspaceId!==binding.workspaceId||snap.workspace?.state!=="ready"||snap.workspace.rootRef!==binding.rootRef)throw Error("full_integration_binding_changed");
    return snap;
  }
  const source=await createGitFileSource({...limits.source,root:binding.rootRef,checkTarget});
  const authority={...args,workspaceId:binding.workspaceId};
  const index=createFileIndex({scope,source,limits:limits.index,checkPressure,
    readRevision:()=>{current();return store.readWorkspaceRevision(authority);},
    publishRevision:({expectedGeneration,revision})=>{current();return store.publishWorkspaceRevision({...authority,expectedGeneration,revision});}});
  const graph=createSymbolGraph({scope,fileIndex:index,checkPressure,limits:limits.graph});
  const context=createContextService({scope,store,taskRuntime,graph});
  const verification=createVerificationService({store,taskRuntime,broker});
  const controller=new AbortController();
  let inFlight=null;
  async function refresh({force=false,signal}={}){
    current();
    if(inFlight)return inFlight;
    const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    const pending=Promise.resolve().then(async()=>{
      try{
        return await admit({principal:scope,taskSessionId,binding,signal:combined,operation:"intelligence.refresh"},async()=>{
          current();
          const files=await index.refresh({principal:scope,force,signal:combined});
          if(files.error)return {published:false,files,graph:null};
          const symbols=await graph.refresh({principal:scope,force,signal:combined});
          return {published:!symbols.error,files,graph:symbols};
        });
      }finally{inFlight=null;}
    });
    inFlight=pending;return pending;
  }
  function capture(){current();return {files:index.capture({principal:scope}),graph:graph.capture({principal:scope})};}
  return Object.freeze({
    refresh,capture,
    markDirty(paths){current();index.markDirty({principal:scope,paths});},
    search(input){current();return index.query({...input,principal:scope});},
    lookup(query){current();return graph.lookup({...(typeof query==="string"?{query}:query),principal:scope});},
    dependencies(input){current();return graph.traverse({...input,principal:scope});},
    impact(base,options={}){const latest=capture();return analyzeImpact({...options,scope,binding,base:base.files,current:latest.files,baseGraph:base.graph,currentGraph:latest.graph});},
    compose(input){current();return context.compose({...input,...args});},
    acknowledge(input){current();return context.acknowledge({...input,...args});},
    task(){return current();},
    checkpoint(input){current();return taskRuntime.checkpoint({...input,...args});},
    recordJob(input){current();return verification.recordJob({...input,...args});},
    assess({plan,currentInputs,environment}){const snap=current();const files=index.capture({principal:scope});if(!files.revision)throw Error("full_index_revision_unavailable");const revision=files.state==="current"?files.revision:{...files.revision,coverage:"partial"};return assessVerification({plan,evidence:snap.session.facts.evidence,currentRevision:revision,currentInputs,environment});},
    async close(){if(closed)return;closed=true;controller.abort();try{await inFlight;}catch{}finally{graph.dispose({principal:scope});index.dispose({principal:scope});}}
  });
}
