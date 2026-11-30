import {FullContractError,FULL_API_VERSION} from "../../../full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_SESSION_OPERATIONS,REMOTE_WORKSPACE_OPERATIONS,REMOTE_INTELLIGENCE_OPERATIONS,WORKSPACE_BROKER_OPERATIONS,ISOLATION_BROKER_OPERATION,INTELLIGENCE_BROKER_OPERATION} from "../../../full-contracts/remote-session.mjs";
import {openSessionStore} from "../session/store.mjs";
import {createTaskRuntime} from "../tasks/runtime.mjs";
import {createRemoteIntelligenceProvider} from "./intelligence-provider.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const ack=saved=>({acknowledged:saved.acknowledged,revision:saved.revision,taskSessionId:saved.session.taskSessionId,status:saved.session.status});
function projectSnapshot(snapshot){
  // Session metadata does not imply authorization to read a local path.
  // Actual path operations must independently validate current allowed roots.
  const workspace=snapshot.workspace;
  return {...snapshot,workspace:workspace?{workspaceId:workspace.workspaceId,taskSessionId:workspace.taskSessionId,mode:workspace.mode,workspaceKind:workspace.workspaceKind,state:workspace.state,branch:workspace.branch,baseCommit:workspace.baseCommit}:null};
}
export function createSessionProvider(){
  let store=null,runtime=null,intelligence=null,agentId=null,epoch=null;
  const available=()=>!!store;
  function initialize({ownerEpoch,configuration,allowedCapabilities}){
    if(configuration?.sessionDirectory===undefined)return;
    require(allowedCapabilities.includes("full.sessions"),"full_capability_unavailable");
    require(typeof configuration.agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(configuration.agentId),"full_unauthorized");
    agentId=configuration.agentId;epoch=ownerEpoch;
    store=openSessionStore({directory:configuration.sessionDirectory,ownerEpoch});
    runtime=createTaskRuntime({store});
    if(allowedCapabilities.includes("full.intelligence"))intelligence=createRemoteIntelligenceProvider({store,taskRuntime:runtime});
  }
  async function close(){const previous=store,provider=intelligence;store=null;runtime=null;intelligence=null;try{await provider?.close();}finally{previous?.close();}}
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
  // Private inherited-IPC surface. Only Core can supply the binding; public
  // request parsing deliberately excludes these operation names.
  for(const operation of [...WORKSPACE_BROKER_OPERATIONS,ISOLATION_BROKER_OPERATION])operations[operation]={
    capability:operation===ISOLATION_BROKER_OPERATION?"full.workspace.isolated":"full.workspace.readonly",available,handler:async(payload,context)=>{
      require(available(),"full_unavailable");
      const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
      require((REMOTE_WORKSPACE_OPERATIONS.includes(call.operation)||REMOTE_INTELLIGENCE_OPERATIONS.includes(call.operation))&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
      require(!context.signal.aborted,"full_cancelled_before_start");
      const args={principal:call.principal,taskSessionId:call.input.taskSessionId};
      if(operation==="full.internal.workspace.snapshot"){
        const view=store.snapshot({...args,consumerId:"workspace-broker"});
        return {session:{revision:view.session.revision,status:view.session.status},workspace:view.workspace};
      }
      require(call.operation==="full.workspace.ensure","full_unauthorized");
      const binding=payload.binding;
      require((binding?.mode==="isolated")===(operation===ISOLATION_BROKER_OPERATION),"full_capability_unavailable");
      require(binding?.taskSessionId===args.taskSessionId&&binding.workspaceKind===call.input.kind&&binding.mode===(call.input.mode??"none"),"full_invalid_workspace_binding");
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
  return Object.freeze({initialize,close,available,operations,
    health(){return {available:true,ownerEpoch:epoch,providers:available()?["sessions"]:[]};},
    // GUI remains unavailable for production activation until memory and
    // authorization gates are met. No account-wide session feed by default.
    snapshot:async({consumerId})=>({apiVersion:FULL_API_VERSION,ownerEpoch:epoch,cursor:{consumerId,producerEpoch:epoch,sequence:0},sessions:[],partial:false})
  });
}
