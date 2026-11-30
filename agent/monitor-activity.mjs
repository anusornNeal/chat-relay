import {humanizeToolCall} from "./toolcall-summary.mjs";
import {activityIcon} from "./toolcall-context.mjs";

// The local monitor reuses Core's TUI activity projection. One bounded row per
// request (not one per start/end); never retain raw request bodies or output.
const MAX_ROWS=40;
const clean=(value,n)=>typeof value==="string"?value.replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim().slice(0,n).toWellFormed():"";
const code=value=>typeof value==="string"&&/^[A-Za-z0-9_.:-]{1,100}$/.test(value)?value:"tool";
const detailed=new Set(["fs.read","fs.write","fs.edit","fs.stat","fs.list","fs.readMany","fs.readMany.relative","fs.editMany","fs.batch","fs.batch.compact","terminal.exec","terminal.exec.compact","terminal.batch.start","terminal.batch.read","terminal.batch.read.compact","terminal.batch.status","terminal.read","terminal.read.compact","terminal.list"]);
const learnLabels={learn_prepare:"Load relevant Learn context",learn_get:"Read Learn memories",learn_put:"Update Learn memory",learn_delete:"Delete Learn memory",learn_feedback:"Rate Learn memory",learn_usage_report:"Report Learn usage"};

export function createMonitorActivity({now=()=>new Date()}={}){
  const rows=new Map(),running=new Set();
  const localTime=new Intl.DateTimeFormat("en-GB",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  let calls=0,errors=0,learnEvents=0,sequence=0;
  const remember=(key,row)=>{rows.set(key,row);while(rows.size>MAX_ROWS)rows.delete(rows.keys().next().value);};
  const stamp=()=>{const at=now();return {at:at.toISOString(),time:localTime.format(at)};};
  return {
    accept(event,payload={}){
      if(event==="tool:start"){
        const key=payload.requestId;
        if(typeof key!=="string"||running.has(key))return;
        calls++;running.add(key);
        const action=code(payload.monitorAction??payload.action),category=action.startsWith("full.")?"Full":clean(payload.category,32)||"Agent";
        // The TUI's descriptive operations are reused only for known routes
        // that do not embed arbitrary request data. Search/filter and unknown
        // arguments are deliberately not forwarded.
        const label=action==="terminal.start"?"Start background task":detailed.has(action)?clean(payload.operation,128):humanizeToolCall({action});
        remember(key,{...stamp(),action,category,icon:activityIcon({action,category,operation:label})||(category==="Full"?"⚙":"·"),operation:label||humanizeToolCall({action}),project:clean(payload.project,64),status:"running",ok:null,durationMs:null});
      }else if(event==="tool:end"){
        const key=payload.requestId;if(!running.delete(key))return;
        if(payload.ok===false)errors++;
        const row=rows.get(key);if(row)Object.assign(row,{status:payload.ok===false?"failed":"done",ok:payload.ok!==false,durationMs:Math.max(0,Math.min(86400000,Math.round(Number(payload.durationMs)||0)))});
      }else if(event==="learn"){
        learnEvents++;
        const activity=payload.activity??{},tool=code(activity.tool);
        remember("learn-"+(++sequence),{...stamp(),action:"learn",category:"Learn",icon:"🧠",operation:learnLabels[tool]||"Learn activity",project:clean(activity.projectKey??(activity.scope==="project"?activity.scopeKey:null),64),status:"done",ok:null,durationMs:null});
      }else return false;
      return true;
    },
    snapshot(){return {calls,errors,active:running.size,learnEvents,activity:[...rows.values()].slice(-MAX_ROWS).map(row=>({...row}))};}
  };
}
