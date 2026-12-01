// Conversation metadata is an attribution hint, never authorization.
// Only the already authorized Worker may construct the internal envelope.
const account=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const activity=value=>typeof value==="string"&&/^act_[a-f0-9]{20}$/.test(value);
export function automaticSessionContext({accountId,activityId,reliableIdentity,scopes,action}={}){
  if(reliableIdentity!==true||!account(accountId)||!activity(activityId)||
    !Array.isArray(scopes)||!["read","write"].every(s=>scopes.includes("*")||scopes.includes(s))||
    typeof action!=="string"||! /^(?:fs|terminal|git|desktop|process)\./.test(action))return undefined;
  return {accountId,activityId};
}
export function validAutomaticSessionContext(value){
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&
    Object.keys(value).length===2&&account(value.accountId)&&activity(value.activityId);
}
