import {FullContractError,FULL_API_VERSION} from "../../../full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_FULL_OPERATIONS} from "../../../full-contracts/remote-session.mjs";
import {openSessionStore} from "../session/store.mjs";
import {createTaskRuntime} from "../tasks/runtime.mjs";

const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const ack=saved=>({acknowledged:saved.acknowledged,revision:saved.revision,taskSessionId:saved.session.taskSessionId,status:saved.session.status});
function projectSnapshot(snapshot){
  // Session metadata does not imply authorization to read a local path.
  // Actual path operations must independently validate current allowed roots.
  const workspace=snapshot.workspace;
  return {...snapshot,workspace:workspace?{workspaceId:workspace.workspaceId,taskSessionId:workspace.taskSessionId,mode:workspace.mode,workspaceKind:workspace.workspaceKind,state:workspace.state,branch:workspace.branch,baseCommit:workspace.baseCommit}:null};
}
export function createSessionProvider(){
  let store=null,runtime=null,agentId=null,epoch=null;
  const available=()=>!!store;
  function initialize({ownerEpoch,configuration,allowedCapabilities}){
    if(configuration?.sessionDirectory===undefined)return;
    require(allowedCapabilities.includes("full.sessions"),"full_capability_unavailable");
    require(typeof configuration.agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(configuration.agentId),"full_unauthorized");
    agentId=configuration.agentId;epoch=ownerEpoch;
    store=openSessionStore({directory:configuration.sessionDirectory,ownerEpoch});
    runtime=createTaskRuntime({store});
  }
  function close(){const previous=store;store=null;runtime=null;previous?.close();}
  const operations=Object.fromEntries(REMOTE_FULL_OPERATIONS.map(operation=>[operation,{capability:"full.sessions",available,handler:async(payload,context)=>{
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
  return Object.freeze({initialize,close,available,operations,
    health(){return {available:true,ownerEpoch:epoch,providers:available()?["sessions"]:[]};},
    // GUI remains unavailable for production activation until memory and
    // authorization gates are met. No account-wide session feed by default.
    snapshot:async({consumerId})=>({apiVersion:FULL_API_VERSION,ownerEpoch:epoch,cursor:{consumerId,producerEpoch:epoch,sequence:0},sessions:[],partial:false})
  });
}
