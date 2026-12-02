import {createAuthorizedFullInvocation} from "../packages/full-contracts/remote-session.mjs";

// One Relay request, existing Core/host authorities and admission boundaries.
// A confirmed earlier stage is deliberately preserved if a later one fails.
export async function prepareCodingTask({input,principal},dispatch){
  let taskSessionId=input.taskSessionId,workspace,intelligence;
  const completed=[];
  const call=(operation,fields)=>dispatch(createAuthorizedFullInvocation({operation,input:fields},principal));
  const blocked=(stage,error)=>({ok:false,error:error??"full_coding_prepare_failed",result:{
    state:"blocked",stage,completed,...(taskSessionId?{taskSessionId}:{}),
    ...(workspace?{workspace}:{}),...(intelligence?{intelligence}:{})
  }});
  if(!taskSessionId){
    const result=await call("full.session.ensure",{
      intent:"create",idempotencyKey:input.idempotencyKey,
      ...(input.title===undefined?{}:{title:input.title}),
      ...(input.projectKey===undefined?{}:{projectKey:input.projectKey})
    });
    const session=result.result?.session;
    if(!result.ok||result.result?.acknowledged!==true||!session?.taskSessionId)
      return blocked("session",result.error??"full_session_not_confirmed");
    taskSessionId=session.taskSessionId;
    completed.push("session");
  }
  if(input.repoPath!==undefined){
    const result=await call("full.workspace.ensure",{taskSessionId,kind:"git",repoPath:input.repoPath,
      ...(input.expectedBranch===undefined?{}:{expectedBranch:input.expectedBranch}),...(input.expectedHead===undefined?{}:{expectedHead:input.expectedHead})});
    if(!result.ok||result.result?.binding?.state!=="ready")
      return blocked("workspace",result.error??"full_workspace_not_ready");
    workspace=result.result.binding;
    completed.push("workspace");
  }
  const result=await call("full.intelligence.refresh",{taskSessionId,taskContext:input.taskContext});
  if(!result.ok)return blocked("intelligence",result.error);
  intelligence=result.result;
  if(intelligence?.published!==true||intelligence.taskContext?.ok!==true||
      intelligence.taskContext?.pack?.requiredContextUnavailable!==false)
    return blocked("intelligence","full_coding_context_incomplete");
  completed.push("intelligence");
  return {ok:true,result:{state:"prepared",taskSessionId,completed,...(workspace?{workspace}:{}),intelligence}};
}
