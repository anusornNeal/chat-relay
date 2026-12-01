import {humanizeToolCall} from "./toolcall-summary.mjs";
import {activityPreview,redactPresentationText} from "./presentation-redaction.mjs";
import {activityIcon} from "./toolcall-context.mjs";
import {historicalDiff,projectActivityDetails,displayActivityPath,activityChangeTotals} from "./activity-capture.mjs";
import {monitorActivityId,normalizeLearnMonitorMetadata} from "../packages/full-contracts/monitor-metadata.mjs";

// The local monitor reuses Core's TUI activity projection. One bounded row per
// request (not one per start/end); never retain raw request bodies or output.
export const MAX_MONITOR_ROWS=100;
const DETAIL_TTL_MS=15*60*1000;
export const SESSION_IDLE_MS=60000,SESSION_HIDE_MS=15*60*1000;
const MAX_SESSION_PRESENCE=127;
const sessionId=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)?value:null;
const clean=(value,n)=>typeof value==="string"?value.replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim().slice(0,n).toWellFormed():"";
const code=value=>typeof value==="string"&&/^[A-Za-z0-9_.:-]{1,100}$/.test(value)?value:"tool";
const detailed=new Set(["fs.read","fs.write","fs.edit","fs.delete","fs.stat","fs.list","fs.readMany","fs.readMany.relative","fs.editMany","fs.batch","fs.batch.compact","terminal.exec","terminal.exec.compact","terminal.batch.start","terminal.batch.read","terminal.batch.read.compact","terminal.batch.status","terminal.read","terminal.read.compact","terminal.list"]);
const learnLabels={learn_prepare:"Load relevant Learn context",learn_get:"Read Learn memories",learn_put:"Update Learn memory",learn_delete:"Delete Learn memory",learn_feedback:"Rate Learn memory",learn_usage_report:"Report Learn usage"};

// Safe bounded metadata; never expose raw commands, search terms, edit bodies or output.
export function describeFullMonitorActivity(action,input={}){
  input=input&&typeof input==="object"?input:{};
  const name=value=>clean((typeof value==="string"?value:"").replace(/\\/g,"/").split("/").filter(Boolean).at(-1),90);
  const count=value=>Array.isArray(value)?value.length:0;
  const files=(verb,values)=>{
    const paths=Array.isArray(values)?[...new Set(values.filter(v=>typeof v==="string"&&v.length>0))]:[];
    return paths.length===1?verb+" "+(name(paths[0])||"file"):paths.length?verb+" "+paths.length+" files":verb+" files";
  };
  switch(action){
    case "full.workspace.read":return files("Read",input.relativePaths??[input.relativePath]);
    case "full.workspace.edit":return files("Edit",(Array.isArray(input.operations)?input.operations:[]).map(o=>o?.relativePath??o?.path));
    case "full.intelligence.refresh":return "Refresh code index";
    case "full.intelligence.context":return "Read task context";
    case "full.intelligence.acknowledge":return "Acknowledge task context";
    case "full.intelligence.search":return "Search code index";
    case "full.intelligence.symbols":return "Find code symbols";
    case "full.intelligence.dependencies":return "Inspect dependencies";
    case "full.intelligence.impact":return "Review affected code";
    case "full.coding.prepare":return "Prepare coding context";
    case "full.session.ensure":return "Prepare task session";
    case "full.session.list":return "List task sessions";
    case "full.session.snapshot":return "Read task session";
    case "full.session.delete":return "Remove task session";
    case "full.session.acknowledge":return "Acknowledge session history";
    case "full.session.export":return "Export task session";
    case "full.task.checkpoint":return "Save task checkpoint";
    case "full.task.plan":return "Update task plan";
    case "full.task.phase":return "Update task phase";
    case "full.task.narrative":return "Update task progress";
    case "full.task.status":return "Update task status";
    case "full.workspace.ensure":return "Prepare task workspace";
    case "full.job.start":return "Start background command";
    case "full.job.read":return "Read job output";
    case "full.job.status":return "Check job status";
    case "full.job.cancel":return "Cancel job";
    case "full.job.reconcile":return "Reconcile job state";
    case "full.verification.plan":return "Plan verification";
    case "full.verification.record":return "Record verification";
    case "full.verification.assess":return "Assess verification";
    case "full.desktop.step":return "Desktop actions · "+count(input.actions)+" steps";
    case "full.desktop.windows":return "List open windows";
    case "full.diagnostics.snapshot":return "Read task diagnostics";
    case "full.diagnostics.mode":return "Change diagnostic mode";
    case "full.diagnostics.export":return "Export diagnostics";
    default:return humanizeToolCall({action});
  }
}
const bytes=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const safeError=value=>typeof value==="string"&&/^[a-z][a-z0-9_]{1,95}$/.test(value)?value:"";

// Retain only a small, redacted display projection of output already delivered
// to the owner chat. No raw commands, replay requests, disk logs or extra RPCs.
export function observedTerminalResult(action,result){
  if(!["terminal.exec","terminal.exec.compact","terminal.read","terminal.read.compact"].includes(action)||!result||typeof result!=="object")return null;
  const exitCode=Number.isSafeInteger(result.exitCode)&&result.status!=="running"&&result.outputDraining!==true?result.exitCode:null;
  const pieces=Array.isArray(result.chunks)?result.chunks.map(c=>typeof c?.text==="string"?c.text:""):[result.stdout,result.stderr].filter(v=>typeof v==="string");
  const size=pieces.reduce((n,v)=>n+v.length,0);
  // Redact before clipping; skip oversized output rather than scan unbounded text.
  const safe=size<=65536?redactPresentationText(pieces.join(Array.isArray(result.chunks)?"":"\n"),size+1).trim():"";
  const partial=size>65536||safe.length>2048||result.truncated===true||result.hasMore===true||result.outputIncomplete===true||Number(result.omittedChars)>0;
  const text=safe.slice(-2048).toWellFormed()|| (partial?"Output omitted by capture limits or compact mode.":"");
  if(!text&&exitCode===null&&!partial)return null;
  return {text,exitCode,partial};
}

export function createMonitorActivity({now=()=>new Date()}={}){
  const rows=new Map(),running=new Map(),details=new Map(),presence=new Map(),outputs=new Map();
  const localTime=new Intl.DateTimeFormat("en-GB",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  let calls=0,errors=0,learnEvents=0,sequence=0;
  // Session liveness is independent of the 100-row activity ring. Retain only
  // bounded display metadata, so a burst of calls cannot hide an active chat.
  const observe=(row)=>{
    const id=sessionId(row.taskSessionId);if(!id)return;
    const at=row.completedAt??Date.parse(row.at),previous=presence.get(id);
    if(previous&&previous.at>at){
      if(!previous.project&&row.project)previous.project=row.project;
      return;
    }
    presence.delete(id);
    presence.set(id,{taskSessionId:id,at,time:localTime.format(new Date(at)),project:row.project||previous?.project||"",failed:row.ok===false});
    while(presence.size>MAX_SESSION_PRESENCE)presence.delete(presence.keys().next().value);
  };
  const remember=(key,row)=>{rows.set(key,row);observe(row);while(rows.size>MAX_MONITOR_ROWS){const first=rows.keys().next().value;details.delete(rows.get(first).requestId);outputs.delete(rows.get(first).requestId);rows.delete(first);}return row;};
  const stamp=()=>{const at=now();return {at:at.toISOString(),time:localTime.format(at)};};
  const prune=()=>{const cutoff=now().getTime()-DETAIL_TTL_MS;for(const row of rows.values())if(Date.parse(row.at)<cutoff){details.delete(row.requestId);outputs.delete(row.requestId);}};
  return {
    accept(event,payload={}){
      if(event==="tool:start"){
        const key=payload.requestId;
        if(typeof key!=="string"||running.has(key))return;
        calls++;
        const action=code(payload.monitorAction??payload.action),category=action.startsWith("full.")?"Full":clean(payload.category,32)||"Agent";
        // The TUI's descriptive operations are reused only for known routes
        // that do not embed arbitrary request data. Search/filter and unknown
        // arguments are deliberately not forwarded.
        const label=action.startsWith("full.")?clean(payload.monitorOperation,128)||describeFullMonitorActivity(action):action==="fs.artifact"?("Export "+(displayActivityPath(payload.detail).split("/").at(-1)||"file")):action==="terminal.start"?(payload.operation==="Commit changes"?"Commit changes":"Start background task"):action.startsWith("fs.search.")?(action==="fs.search.start"?"Search project files":"Read search results"):detailed.has(action)?clean(payload.operation,128):humanizeToolCall({action});
        const row=remember(key,{requestId:"monitor-"+(++sequence),...stamp(),action,category,icon:activityIcon({action,category,operation:label})||(category==="Full"?"⚙":"·"),operation:label||humanizeToolCall({action}),project:clean(payload.project,64),taskSessionId:sessionId(payload.monitorTaskSessionId),status:"running",ok:null,durationMs:null,requestBytes:bytes(payload.requestBytes),responseBytes:null,error:"",pollKey:typeof payload.monitorPollKey==="string"&&/^[a-f0-9]{24}$/.test(payload.monitorPollKey)?payload.monitorPollKey:null,query:clean(payload.query,180),searchScope:clean(payload.searchScope,180),detail:detailed.has(action)||action==="terminal.start"&&label==="Commit changes"?clean(payload.detail,160):""});
        running.set(key,row);
      }else if(event==="tool:end"){
        const key=payload.requestId,row=running.get(key);if(!row)return;running.delete(key);
        const terminal=payload.activityDetails?.terminal;
        const exitCode=terminal?terminal.exitCode:payload.activityDetails?.exitCode;
        const exitFailed=Number.isInteger(exitCode)&&exitCode!==0;
        if(Number.isSafeInteger(exitCode))row.exitCode=exitCode;
        if(rows.get(key)===row&&terminal&&(terminal.text||terminal.partial))outputs.set(row.requestId,terminal);
        const failed=payload.ok===false||exitFailed;
        if(failed)errors++;
        {
          if(rows.get(key)===row&&payload.activityDetails){
            if(row.operation==="Commit changes"&&!failed&&payload.activityDetails.commitSubject)row.detail=activityPreview(payload.activityDetails.commitSubject,160);
            const {commitSubject,terminal,...extra}=payload.activityDetails;
            // A commit subject is already shown inline; no redundant expansion.
            if(extra.files?.length||extra.omitted||extra.query||extra.searchScope||extra.exitCode!==null&&extra.exitCode!==undefined&&extra.exitCode!==0||extra.resultCount!==null&&extra.resultCount!==undefined)details.set(row.requestId,extra);
            const totals=activityChangeTotals(payload.activityDetails);
            if(totals)Object.assign(row,totals);
          }
          Object.assign(row,{status:payload.status==="cancelled"?"cancelled":failed?"failed":"done",ok:!failed,durationMs:bytes(payload.durationMs)===null?null:Math.min(86400000,payload.durationMs),responseBytes:bytes(payload.responseBytes),error:safeError(payload.error)||(exitFailed?"command_exit_nonzero":""),completedAt:now().getTime()});
          observe(row);
        }
      }else if(event==="learn"){
        learnEvents++;
        const activity=payload.activity??{},tool=code(activity.tool);
        const change=activity.change??{},rowId="learn-"+(++sequence),metadata=activity.ok===false?null:normalizeLearnMonitorMetadata(activity.metadata);
        const retrieved=metadata?.retrieved;
        const mutation=tool==="learn_put"&&activity.ok!==false&&["created","updated"].includes(change.type)&&change.key;
        const summary=mutation?activityPreview(change.summary):"";
        const operation=mutation&&change.type==="created"?"Add Learn memory":retrieved!==undefined?(tool==="learn_get"?"Read ":"Load ")+retrieved+(retrieved===1?" Learn memory":" Learn memories"):learnLabels[tool]||"Learn activity";
        const detail=metadata?.evaluated!==undefined?metadata.evaluated+" evaluated · "+metadata.applied+" applied · "+metadata.verified+" verified":summary||[clean(change.key,100),clean(change.scope??activity.scopeSummary,50)].filter(Boolean).join(" · ");
        remember(rowId,{requestId:rowId,...stamp(),conversationId:monitorActivityId(payload.monitorConversationId),taskSessionId:sessionId(payload.monitorTaskSessionId),action:"learn",category:"Learn",icon:"🧠",operation,project:clean(change.scope==="project"?change.scopeKey:activity.projectKey,64),detail:clean(detail,160),status:activity.ok===false?"failed":"done",ok:activity.ok!==false,durationMs:bytes(activity.durationMs)});
        if(retrieved!==undefined&&retrieved>0)details.set(rowId,{files:[],omitted:0,learn:metadata});
        else if(mutation)details.set(rowId,{files:[],omitted:0,learn:{change:{key:clean(change.key,100),scope:clean(change.scope,20),kind:clean(change.kind,40),summary}}});
      }else return false;
      return true;
    },
    snapshot(){
      prune();const current=now().getTime();
      const activeIds=new Set();
      for(const row of running.values()){
        const id=sessionId(row.taskSessionId);
        if(!id)continue;
        activeIds.add(id);
        if(!presence.has(id))observe(row);
      }
      for(const [id,entry] of presence)if(!activeIds.has(id)&&current-entry.at>=SESSION_HIDE_MS)presence.delete(id);
      const sessionPresence=[...presence.values()].map(({at,...entry})=>({...entry,ageMs:Math.max(0,current-at),working:activeIds.has(entry.taskSessionId)}));
      return {calls,errors,active:running.size,learnEvents,sessionPresence,activity:[...rows.values()].slice(-MAX_MONITOR_ROWS).map(({conversationId,completedAt,...row})=>({...row,elapsedMs:row.status==="running"?Math.max(0,current-Date.parse(row.at)):null,hasDetails:details.has(row.requestId),...(outputs.has(row.requestId)?{hasOutput:true}:{})}))};
    },
    bindSession(requestId,taskSessionId){
      const row=rows.get(requestId)??running.get(requestId);
      if(!row||row.taskSessionId||!sessionId(taskSessionId))return false;
      row.taskSessionId=taskSessionId;observe(row);return true;
    },
    bindConversation(conversationId,taskSessionId){
      if(!monitorActivityId(conversationId)||typeof taskSessionId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(taskSessionId))return false;
      let changed=false;
      for(const row of rows.values())if(row.conversationId===conversationId&&!row.taskSessionId){row.taskSessionId=taskSessionId;observe(row);changed=true;}
      return changed;
    },
    forgetSession(taskSessionId){
      presence.delete(taskSessionId);
      for(const [key,row] of rows){if(row.taskSessionId===taskSessionId){details.delete(row.requestId);outputs.delete(row.requestId);rows.delete(key);}}
      for(const row of running.values())if(row.taskSessionId===taskSessionId)row.taskSessionId=null;
    },
    detail(activityId,fileId){
      prune();
      const row=[...rows.values()].find(item=>item.requestId===activityId);
      const detail=row?details.get(activityId):null;
      if(fileId!==undefined){
        const file=detail?.files.find(f=>f.fileId===fileId);
        return {activityId,fileId,...historicalDiff(file?.pair)};
      }
      return {activityId,...projectActivityDetails(detail),...(detail?.learn?{learn:detail.learn}:{}),...(row&&outputs.has(activityId)?{terminal:outputs.get(activityId)}:{})};
    }
  };
}
