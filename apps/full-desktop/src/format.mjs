// Presentation copy is deterministic. Shell text is never interpreted as intent.
const labels={
  "fs.read":["Read file","file","Read failed"],"filesystem.read":["Read file","file","Read failed"],
  "workspace.read":["Read workspace files","file","Read failed"],"fs.readMany":["Read files","file","Read failed"],
  "filesystem.readMany":["Read files","file","Read failed"],"fs.batch":["Read workspace data","file","Read failed"],
  "filesystem.batch":["Read workspace data","file","Read failed"],"fs.search":["Search project files","search","Search failed"],
  "filesystem.search":["Search project files","search","Search failed"],"fs.search.start":["Search project files","search","Search failed"],"fs.search.read":["Read search results","search","Search failed"],"intelligence.search":["Search project files","search","Search failed"],
  "intelligence.context":["Read project context","layers","Read failed"],"intelligence.symbols":["Inspect symbols","search","Symbol lookup failed"],
  "intelligence.dependencies":["Inspect dependencies","layers","Dependency lookup failed"],"intelligence.impact":["Inspect affected code","layers","Impact lookup failed"],
  "intelligence.refresh":["Refresh project index","layers","Index refresh failed"],"index.refresh":["Refresh project index","layers","Index refresh failed"],
  "fs.list":["List files","file","File listing failed"],"fs.stat":["Inspect file","file","File lookup failed"],
  "fs.write":["Write file","file","Write failed"],"fs.edit":["Update file","file","Update failed"],
  "filesystem.write":["Write file","file","Write failed"],"filesystem.edit":["Update file","file","Update failed"],
  "workspace.edit":["Update workspace files","file","Update failed"],"fs.editMany":["Update files","file","Update failed"],
  "terminal.exec":["Run command","terminal","Command failed"],"terminal.start":["Start command","terminal","Command failed"],
  "terminal.read":["Read command output","terminal","Output unavailable"],"job.start":["Start job","terminal","Job start failed"],
  "job.read":["Read job output","terminal","Output unavailable"],"job.output":["Read job output","terminal","Output unavailable"],
  "job.status":["Check job status","terminal","Job status unavailable"],"job.cancel":["Cancel job","terminal","Cancellation failed"],
  "job.reconcile":["Check job outcome","terminal","Outcome unavailable"],"test.run":["Run tests","terminal","Tests failed"],
  "build.run":["Build app","terminal","Build failed"],"verification.assess":["Assess verification","layers","Assessment failed"],
  "verification.record":["Record verification","layers","Recording failed"],"verification.plan":["Prepare verification","layers","Preparation failed"],
  "session.ensure":["Prepare session","activity","Session preparation failed"],"session.list":["Read sessions","layers","Session lookup failed"],
  "session.snapshot":["Read session","layers","Session lookup failed"],"session.observed":["Start monitoring","activity","Monitoring failed"],
  "session.export":["Export session","file","Export failed"],"session.delete":["Remove session","file","Removal failed"],
  "task.checkpoint":["Update progress","activity","Update failed"],"task.status":["Update session status","activity","Update failed"],
  "task.plan":["Update plan","activity","Update failed"],"task.phase":["Update phase","activity","Update failed"],
  "task.narrative":["Update progress","activity","Update failed"],"workspace.ensure":["Prepare workspace","layers","Workspace preparation failed"],
  "desktop.step":["Use desktop","layers","Desktop action failed"],"desktop.screenshot":["Capture screen","file","Capture failed"],
  "desktop.windows":["Inspect windows","layers","Window lookup failed"],"agent.connected":["Connect agent","relay","Connection failed"],
  "agent.discovery":["Discover agent","relay","Discovery failed"],"agent.quit":["Stop agent","relay","Shutdown failed"],
  "changes.list":["Read file changes","file","Changes unavailable"],"changes.diff":["Read file diff","file","Diff unavailable"]
};
const safeText=value=>typeof value==="string"?value:"";
export function activityView(event){
  const action=safeText(event?.action).replace(/^full\./,"");
  let [title,icon,failure]=labels[action]??["Tool activity","activity","Operation failed"];
  // A bounded label prepared by the local agent may add counts for file reads.
  const operation=safeText(event?.operation);
  if(/^(?:fs|filesystem)\.(?:read|readMany|batch|search)$/.test(action)&&/^(?:Read \d+ files?|Search project files)(?:$| ·)/.test(operation))title=operation.split(" · ")[0];
  if(action==="terminal.exec"&&operation==="Review Git status")title="Check Git status";
  if(event?.ok===false){title=failure;icon="alert";}
  const detail=safeText(event?.path)||safeText(event?.project);
  return {title,icon,detail,failed:event?.ok===false,running:event?.status==="running",action:safeText(event?.action)||safeText(event?.type)};
}
// Rows share their presentation between filtering and rendering for one snapshot.
export function activityRows(events){
  return events.map(event=>({event,formatted:activityView(event)}));
}
export function filterActivityRows(rows,query="",issuesOnly=false){
  const needle=safeText(query).trim().toLocaleLowerCase();
  if(!needle&&!issuesOnly)return rows;
  return rows.filter(({event,formatted})=>(!issuesOnly||event.ok===false)&&
    (!needle||[formatted.title,formatted.detail,event.project].join(" ").toLocaleLowerCase().includes(needle)));
}
export function sessionLabel(status){
  return ({active:"In progress",pending:"Pending",running:"Running",blocked:"Blocked","ready-for-review":"Ready for review",completed:"Completed",failed:"Failed",cancelled:"Cancelled","outcome-unknown":"Outcome unknown",monitoring:"Monitoring",observing:"Monitoring"})[status]??"Unknown";
}
export function statusTone(status){
  if(["failed","outcome-unknown"].includes(status))return "red";
  if(["blocked","cancel-requested"].includes(status))return "amber";
  if(["active","running","monitoring","observing"].includes(status))return "green";
  return "gray";
}
export function connectionView(connection,relay){
  if(connection==="denied")return {label:"Access unavailable",tone:"red",stale:false};
  if(connection==="connecting")return {label:"Connecting",tone:"amber",stale:false};
  if(connection!=="connected")return {label:"Agent unavailable",tone:"amber",stale:true};
  const state=safeText(relay?.connection);
  if(state==="connected")return {label:"Connected",tone:"green",stale:false};
  if(["connecting","reconnecting","retrying"].includes(state))return {label:"Reconnecting",tone:"amber",stale:true};
  if(["disconnected","offline","closed","idle"].includes(state))return {label:"Relay offline",tone:"amber",stale:true};
  return {label:"Unknown",tone:"gray",stale:false};
}
export function durationLabel(seconds){
  const total=Number.isFinite(seconds)?Math.max(0,Math.floor(seconds)):0;
  const hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60),rest=total%60;
  return hours?`${hours}h ${minutes}m`:minutes?`${minutes}m ${rest}s`:`${rest}s`;
}
let timeFormatter;
export function resetTimeFormatter(){timeFormatter=undefined;}
export function timeLabel(value){
  if(!value)return "";
  const date=new Date(value);
  if(Number.isNaN(date.valueOf()))return safeText(value).slice(0,16);
  // Read local clock fields on every call, so an OS timezone change or a DST
  // boundary cannot leave a cached default-zone formatter showing stale time.
  // UTC is only the formatting carrier; locale digits/hour cycle stay native.
  const clock=Date.UTC(2000,0,1,date.getHours(),date.getMinutes(),date.getSeconds());
  timeFormatter??=new Intl.DateTimeFormat([],{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false,timeZone:"UTC"});
  return timeFormatter.format(clock);
}
export function verificationLabel(outcome){
  return ({pass:"Passed",passed:"Passed",fail:"Failed",failed:"Failed",blocked:"Blocked","not-run":"Not run",unknown:"Outcome unknown"})[outcome]??"Not verified";
}
export function fileStatusLabel(status){
  return ({modified:"Modified",added:"Added",deleted:"Deleted",renamed:"Renamed",untracked:"Untracked",conflicted:"Conflicted","type-changed":"Type changed"})[status]??"Unknown";
}
export function fileStatusCode(status){
  return ({modified:"M",added:"A",deleted:"D",renamed:"R",untracked:"?",conflicted:"U","type-changed":"T"})[status]??"?";
}
export function diffLines(text){
  let oldLine=0,newLine=0,inHunk=false;
  const lines=safeText(text).split("\n"),visible=lines.slice(0,600);
  const rows=visible.map(line=>{
    const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if(hunk){oldLine=Number(hunk[1]);newLine=Number(hunk[2]);inHunk=true;return {type:"meta",oldLine:"",newLine:"",sign:"",text:line};}
    const sign=line[0];
    if(inHunk&&sign==="+")return {type:"add",oldLine:"",newLine:newLine++,sign,text:line.slice(1)};
    if(inHunk&&sign==="-")return {type:"remove",oldLine:oldLine++,newLine:"",sign,text:line.slice(1)};
    if(inHunk&&sign===" ")return {type:"context",oldLine:oldLine++,newLine:newLine++,sign:"",text:line.slice(1)};
    return {type:"meta",oldLine:"",newLine:"",sign:"",text:line};
  });
  if(lines.length>visible.length)rows.push({type:"meta",oldLine:"",newLine:"",sign:"",text:"Additional diff lines omitted"});
  return rows;
}
