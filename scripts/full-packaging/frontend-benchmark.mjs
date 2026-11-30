// Bounded source comparison; no native/GUI memory or whole-app speed claim.
// node scripts/full-packaging/frontend-benchmark.mjs --baseline-root <214db52 checkout>
//   --candidate-root <checkout> --output <owning repo/.workspace/.../report.json>
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile,mkdir,writeFile} from "node:fs/promises";
import {resolve,dirname} from "node:path";
import {pathToFileURL,fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";

const args={};
for(let i=2;i<process.argv.length;i+=2){
  const key=process.argv[i],value=process.argv[i+1];
  if(!["--baseline-root","--candidate-root","--output","--frames","--rounds"].includes(key)||!value)throw Error("Expected explicit baseline/candidate/output and bounded optional frames/rounds");
  args[key]=value;
}
if(!args["--baseline-root"]||!args["--output"])throw Error("--baseline-root and --output are required");
const baselineRoot=resolve(args["--baseline-root"]),candidateRoot=resolve(args["--candidate-root"]??fileURLToPath(new URL("../..",import.meta.url)));
const frames=Number(args["--frames"]??50),rounds=Number(args["--rounds"]??5);
if(!Number.isSafeInteger(frames)||frames<1||frames>500||!Number.isSafeInteger(rounds)||rounds<3||rounds>9)throw Error("frames 1..500 and rounds 3..9 required");
const files=["apps/full-desktop/src/App.svelte","apps/full-desktop/src/format.mjs","apps/full-desktop/src/view-state.mjs"];
async function sources(root){
  const entries=await Promise.all(files.map(async name=>{
    const bytes=await readFile(resolve(root,name));return [name,{sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,text:bytes.toString("utf8")}];
  }));
  return Object.fromEntries(entries);
}
const [baselineSources,candidateSources,baseline,candidate,baselineState,candidateState]=await Promise.all([
  sources(baselineRoot),sources(candidateRoot),
  import(pathToFileURL(resolve(baselineRoot,files[1])).href),import(pathToFileURL(resolve(candidateRoot,files[1])).href),
  import(pathToFileURL(resolve(baselineRoot,files[2])).href),import(pathToFileURL(resolve(candidateRoot,files[2])).href)
]);
const baselineApp=baselineSources[files[0]].text;
assert.ok(baselineApp.includes("events.filter(event=>{")&&baselineApp.includes("{@const formatted=activityView(event)}"),
  "baseline activity algorithm must match the REL-61 implementation");
const events=Array.from({length:100},(_,i)=>({requestId:"event-"+i,
  action:i%4===0?"fs.search":i%4===1?"terminal.exec":i%4===2?"fs.readMany":"build.run",
  operation:i%4===2?"Read 4 files · 1KB":"Run command",path:"src/example-"+i+".ts",project:"chat-relay",ok:i%7!==0,
  at:new Date(Date.UTC(2026,10,30,0,0,i)).toISOString()}));
const dates=events.map(event=>event.at),queries=["","command","failed"];
for(const value of dates)assert.equal(candidate.timeLabel(value),baseline.timeLabel(value),"time label parity");
function baselineRows(query){
  return events.filter(event=>{
    const formatted=baseline.activityView(event);
    return !query||[formatted.title,formatted.detail,event.project].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  }).map(event=>({event,formatted:baseline.activityView(event)}));
}
const prepared=candidate.activityRows(events);
for(const query of queries)assert.deepEqual(candidate.filterActivityRows(prepared,query),baselineRows(query),"activity parity");
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
function measure(fn){
  let checksum=0;
  const start=performance.now();
  for(let i=0;i<frames;i++)checksum+=fn();
  return {ms:performance.now()-start,checksum};
}
function compare(name,before,after){
  before();after();
  const values={baseline:[],candidate:[]};let checksum;
  for(let round=0;round<rounds;round++){
    for(const which of round%2?["candidate","baseline"]:["baseline","candidate"]){
      const sample=measure(which==="baseline"?before:after);values[which].push(sample.ms);
      checksum??=sample.checksum;assert.equal(sample.checksum,checksum,name+" checksum parity");
    }
  }
  const baselineMedianMs=median(values.baseline),candidateMedianMs=median(values.candidate);
  return {name,frames,rounds,baselineMs:values.baseline,candidateMs:values.candidate,baselineMedianMs,candidateMedianMs,
    medianReductionPercent:100*(1-candidateMedianMs/baselineMedianMs),checksum};
}
const timings=[
  compare("100 activity timestamps per snapshot",
    ()=>dates.reduce((count,value)=>count+baseline.timeLabel(value).length,0),
    ()=>dates.reduce((count,value)=>count+candidate.timeLabel(value).length,0)),
  compare("100 activity rows with three filter/render passes",
    ()=>queries.reduce((count,query)=>count+baselineRows(query).reduce((n,row)=>n+row.formatted.title.length,0),0),
    ()=>{const rows=candidate.activityRows(events);return queries.reduce((count,query)=>count+candidate.filterActivityRows(rows,query).reduce((n,row)=>n+row.formatted.title.length,0),0);})
];
function storageRun(createStore){
  let writes=0,text="";
  const store=createStore({getItem:()=>text||null,setItem:(_key,value)=>{writes++;text=value;},removeItem:()=>{text="";}});
  for(let i=0;i<100;i++){
    const position=Math.floor(i/10);
    store.write("scope-a","session-a","Activity",{Activity:position});
    assert.equal(JSON.parse(text).scroll.Activity,position,"every changed scroll is immediately durable");
  }
  return {writes,last:JSON.parse(text)};
}
const beforeStorage=storageRun(baselineState.createViewStateStore),afterStorage=storageRun(candidateState.createViewStateStore);
assert.deepEqual(afterStorage.last,beforeStorage.last);
const identity=source=>Object.fromEntries(Object.entries(source).map(([name,{text,...entry}])=>[name,entry]));
const report={kind:"frontend bounded source benchmark",node:process.version,platform:process.platform,
  generatedAt:new Date().toISOString(),baselineRoot,candidateRoot,baseline:identity(baselineSources),candidate:identity(candidateSources),
  workload:{rows:100,frames,rounds,queries,order:"alternating baseline/candidate",forcedGc:false},timings,
  repeatedMetadata:{operations:100,distinctPositions:10,baselineWrites:beforeStorage.writes,candidateWrites:afterStorage.writes,changedPositionsSynchronous:true},
  limits:["Node V8 formatting/projection microbenchmark, not actual WebView2 render time.",
    "No proxy allocation, native tree memory, idle CPU, disk I/O latency or drift conclusion is derived from this measurement.",
    "Metadata counts use a synchronous in-memory storage fixture; actual X-to-tray restoration needs the separate native GUI test."]};
const output=resolve(args["--output"]);await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+"\n","utf8");
console.log(JSON.stringify({output,timings:timings.map(({name,baselineMedianMs,candidateMedianMs,medianReductionPercent})=>({name,baselineMedianMs,candidateMedianMs,medianReductionPercent})),repeatedMetadata:report.repeatedMetadata}));
