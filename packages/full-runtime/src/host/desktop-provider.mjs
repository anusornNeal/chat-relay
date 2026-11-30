import {FullContractError} from "../../../full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_DESKTOP_OPERATIONS} from "../../../full-contracts/remote-session.mjs";
const check=(ok,code)=>{if(!ok)throw new FullContractError(code);};
/** Private inherited IPC only. The authenticated public invocation remains
 * unchanged; Core supplies journal fields, never caller-produced stop proof. */
export function desktopSessionHandler(current){
  return async(payload,context)=>{
    const {store,agentId}=current();
    check(store&&!context.signal.aborted,"full_unavailable");
    const call=parseAuthorizedFullInvocation(payload?.invocation,agentId);
    check(REMOTE_DESKTOP_OPERATIONS.includes(call.operation)&&call.input.taskSessionId===context.taskSessionId,"full_unauthorized");
    const scope={principal:call.principal,taskSessionId:call.input.taskSessionId};
    const view=store.snapshot({...scope,consumerId:"desktop-broker"});
    check(view.workspace?.workspaceKind==="desktop"&&view.workspace.mode==="none"&&view.workspace.state==="ready","full_workspace_not_ready");
    if(payload.kind==="snapshot")return {workspaceId:view.workspace.workspaceId,status:view.session.status};
    check(call.operation==="full.desktop.step","full_unauthorized");
    const args={...scope,attemptId:payload.attemptId,requestFingerprint:payload.requestFingerprint};
    if(payload.kind==="lookup")return store.lookupDesktopAction(args);
    if(payload.kind==="reserve")return store.beginDesktopAction({...args,claims:payload.claims});
    if(payload.kind==="finish")return store.finishDesktopAction({...args,previousOwnerEpoch:payload.previousOwnerEpoch,state:payload.state,notIssued:payload.notIssued??false});
    throw new FullContractError("full_capability_unavailable");
  };
}
