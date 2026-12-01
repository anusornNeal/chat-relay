// Advisory routing on the existing Learn preparation path. No agent lookup,
// storage, extra tool call, model detection, or automatic source mutation.
const implementation=/\b(?:implement(?:ation)?|refactor(?:ing)?|fix\s+(?:a\s+)?bug|coding|code\s+review|regression|root\s+cause|feature|architecture|impact\s+analysis|debug(?:ging)?|multi[- ]file)\b|(?:เขียนโค้ด|แก้(?:โค้ด|บั๊ก|บัก)|พัฒนา(?:ระบบ|ฟีเจอร์)|รีแฟกเตอร์|สถาปัตยกรรม|หลายไฟล์|หาสาเหตุ|หลายการ์ด)/i;
const complex=/\b(?:multi[- ](?:file|module|card)|cross[- ](?:module|cutting)|root\s+cause|regression|refactor(?:ing)?|architecture|impact\s+analysis|feature|bug|jira|acceptance\s+criteria|dependencies|lifecycle|race\s+condition)\b|(?:หลายไฟล์|หลายโมดูล|หลายการ์ด|หาสาเหตุ|แก้บั๊ก|แก้บัก|ฟีเจอร์|สถาปัตยกรรม|รีแฟกเตอร์|ตรวจผลกระทบ|รีเกรสชัน)/i;
const narrow=/\b(?:single[- ]file|one[- ]line|typo|trivial|small\s+(?:fix|change)|simple\s+(?:fix|edit)|rename\s+(?:a\s+)?(?:file|variable))\b|(?:แก้คำผิด|แก้บรรทัดเดียว|แก้ไฟล์เดียว|เปลี่ยนสี|เปลี่ยนข้อความ|แก้เล็กน้อย)/i;
const supportedPhases=new Set(["plan","implement","review","test","general"]);
const validActivity=value=>typeof value==="string"&&/^act_[a-f0-9]{20}$/.test(value);
export function recommendCodingRoute({query,phase,toolHint,codingComplexity,agentId,projectKey,cwd}={}){
  if(codingComplexity==="simple"||!supportedPhases.has(phase))return undefined;
  const goal=typeof query==="string"?query.slice(0,1200).trim():"";
  const explicit=codingComplexity==="complex";
  if(!goal)return undefined;
  // Without an explicit coding profile, require a project signal and a coding
  // phase. Generic discussion of features/architecture is not a coding task.
  if(!explicit&&(!(projectKey||cwd)||phase==="general"||!implementation.test(goal+" "+String(toolHint??"").slice(0,80))||
    !complex.test(goal)||narrow.test(goal)))return undefined;
  return {
    strategy:"full-preferred",capability:"full.coding.prepare",operation:"full.coding.prepare",
    ...(agentId?{agentId}:{}),...(projectKey?{projectKey}:{}),...(cwd?{repoPathHint:cwd}:{}),
    taskContext:{consumerId:"coding-task",phase:phase==="plan"||phase==="general"?"prepare":phase,query:goal.slice(0,512).toWellFormed()},
    guidance:"Prefer one Full preparation before broad coding discovery, not per phase. Confirm agent capability and registered Git checkout; pass repoPath and current requirements. Reuse taskSessionId and current context if already prepared. Refresh only for stale context or relevant changes. No implicit worktree. Read live candidates; expand/inspect impact as needed and verify in one final batch. Older Full: ensure session, bind workspace, refresh taskContext once. Legacy remains available when Full is unavailable before effects; never replay uncertain writes."
  };
}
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
