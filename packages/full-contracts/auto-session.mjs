// Conversation metadata is an attribution hint, never authorization.
// Only the already authorized Worker may construct the internal envelope.
const account=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const activity=value=>typeof value==="string"&&/^act_[a-f0-9]{20}$/.test(value);
// Compatibility parser for older Workers. Never create or bind a session.
export function validAutomaticSessionContext(value){
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&
    Object.keys(value).length===2&&account(value.accountId)&&activity(value.activityId);
}
