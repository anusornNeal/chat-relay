// A small, content-free projection shared by Worker, relay and local monitor.
const scopes=new Set(["global","project","agent"]);
const kinds=new Set(["preference","response_style","work_style","coding_style","problem_solving","project_context","tool_pattern","workflow","correction","agent_context"]);
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=100?value:undefined;
const key=value=>typeof value==="string"&&/^[a-z0-9][a-z0-9_.:-]{0,79}$/.test(value)&&! /^(?:sk-|gh[pousr]_)/i.test(value)?value:null;
export const monitorAccountId=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)?value:null;
export const monitorActivityId=value=>typeof value==="string"&&/^act_[a-f0-9]{20}$/.test(value)?value:null;
export function normalizeLearnMonitorMetadata(value){
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const retrieved=count(value.retrieved);
  if(retrieved!==undefined){
    const items=[];
    for(const item of (Array.isArray(value.items)?value.items:[]).slice(0,8)){
      const name=key(item?.key);
      if(name&&scopes.has(item.scope)&&kinds.has(item.kind))items.push({key:name,scope:item.scope,kind:item.kind});
    }
    return {retrieved,items:items.slice(0,retrieved)};
  }
  const evaluated=count(value.evaluated),applied=count(value.applied),verified=count(value.verified);
  if(evaluated===undefined||applied===undefined||verified===undefined||applied>evaluated||verified>applied)return null;
  return {evaluated,applied,verified};
}
export function learnMonitorMetadata(tool,body){
  if(!body||typeof body!=="object")return null;
  if(tool==="learn_usage_report")return normalizeLearnMonitorMetadata(body);
  const items=tool==="learn_prepare"?body.preparedContext?.items:tool==="learn_get"?body.items:null;
  return Array.isArray(items)?normalizeLearnMonitorMetadata({retrieved:Math.min(items.length,100),items}):null;
}
