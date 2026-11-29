// Full-side client: all actual admission and process authority stays in Core.
// The trusted local transport authenticates owner/session; Core derives scopes,
// canonical resource keys and containment. No caller-supplied claim or proof.
const validId=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
function identity(taskSessionId,jobId){
  if(!validId(taskSessionId)||!validId(jobId))throw new Error("full_invalid_resource_request");
  return {taskSessionId,jobId};
}
export function createResourceClient(callCore){
  if(typeof callCore!=="function")throw new Error("full_resource_broker_required");
  return Object.freeze({
    executeReady({taskSessionId,attemptId,operation,arguments:args={},priority="task",dependenciesReady},options={}){
      if(dependenciesReady!==true)throw new Error("full_dependency_not_ready");
      if(!validId(taskSessionId)||!validId(attemptId)||typeof operation!=="string"||!operation||
        !["interactive","task","background"].includes(priority))throw new Error("full_invalid_resource_request");
      return callCore("full.resources.execute",{taskSessionId,attemptId,operation,arguments:args,priority},options);
    },
    status({taskSessionId,jobId},options={}){return callCore("full.resources.status",identity(taskSessionId,jobId),options);},
    cancel({taskSessionId,jobId},options={}){return callCore("full.resources.cancel",identity(taskSessionId,jobId),options);},
    reconcile({taskSessionId,jobId},options={}){return callCore("full.resources.reconcile",identity(taskSessionId,jobId),options);},
  });
}
