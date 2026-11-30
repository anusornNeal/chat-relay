// Public session views contain recorded facts and bounded producer metadata.
// Reading session metadata never authorizes filesystem access or private
// recovery/verification launch inputs.
export function projectJob({requestFingerprint,recovery,verification,...job}){
  return {...job,...(verification?{verification:{checkId:verification.check.checkId,revision:verification.revision,observationState:verification.observationState}}:{})};
}
export function projectWorkspace(workspace){
  return workspace?{workspaceId:workspace.workspaceId,taskSessionId:workspace.taskSessionId,mode:workspace.mode,workspaceKind:workspace.workspaceKind,state:workspace.state,branch:workspace.branch,baseCommit:workspace.baseCommit}:null;
}
export function projectSnapshot(snapshot){
  return {...snapshot,jobs:snapshot.jobs.map(projectJob),workspace:projectWorkspace(snapshot.workspace)};
}
