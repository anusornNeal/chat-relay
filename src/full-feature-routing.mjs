// Compatibility for already released agents. Core tools are the default;
// no automatic coding route or complexity-based Full recommendation.
const validActivity=value=>typeof value==="string"&&/^act_[a-f0-9]{20}$/.test(value);
// The key/title match Automatic Session Binding exactly, so existing legacy
// activity and one-shot coding preparation share the same conversation session.
// Unreliable transport session IDs never qualify. Explicit task identity wins.
export function codingPrepareInput(input,activity){
  if(!input||typeof input!=="object"||Array.isArray(input)||
      Object.hasOwn(input,"taskSessionId")||Object.hasOwn(input,"idempotencyKey")||
      Object.hasOwn(input,"title")||Object.hasOwn(input,"projectKey")||
      activity?.reliableIdentity!==true||!validActivity(activity.activityId))return input;
  return {...input,idempotencyKey:"auto-chat-"+activity.activityId,title:"Chat "+activity.activityId.slice(-8)};
}
