import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {setTimeout as abortableDelay} from "node:timers/promises";
import {randomUUID,createHash} from "node:crypto";
import {fileURLToPath,pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";
import {redactPresentationText} from "../../agent/full-desktop-broker.mjs";
import {processTreeSnapshot,compareProcessSnapshots,remainingProcessIdentities} from "./performance-processes.mjs";
import {connectMinimalObserver} from "./webview-minimal-observer.mjs";

// Actual release WebView + authenticated IPC. Lifecycle/status fault snapshots
// are controlled fixtures; live Core/Worker integration is a separate check.
// CDP is enabled only in this disposable child via its environment.
// https://playwright.dev/docs/webview2
const {values}=parseArgs({options:{binary:{type:"string"},output:{type:"string"},playwright:{type:"string"},"changes-edge-cases":{type:"boolean",default:false},"acceptance-details":{type:"boolean",default:false},"retention-probe-minutes":{type:"string",default:"0"},"soak-observer":{type:"string",default:"playwright"},"soak-only":{type:"boolean",default:false},"soak-tab-ticks":{type:"string",default:"15"},"soak-minutes":{type:"string",default:"0"},cycles:{type:"string",default:"20"}}});
assert.equal(process.platform,"win32");
assert.ok(values.binary&&values.output);
const sourceBinary=path.resolve(values.binary),out=path.resolve(values.output),soakMinutes=Number(values["soak-minutes"]),cycles=Number(values.cycles);
assert.ok(Number.isFinite(soakMinutes)&&soakMinutes>=0&&soakMinutes<=30);
assert.ok(Number.isInteger(cycles)&&cycles>=1&&cycles<=20);
const retentionProbeMinutes=Number(values["retention-probe-minutes"]);assert.ok(Number.isFinite(retentionProbeMinutes)&&retentionProbeMinutes>=0&&retentionProbeMinutes<=5);
const soakObserver=values["soak-observer"],soakTabTicks=Number(values["soak-tab-ticks"]),soakOnly=values["soak-only"];assert.ok(["playwright","minimal"].includes(soakObserver));assert.ok(Number.isInteger(soakTabTicks)&&soakTabTicks>=3&&soakTabTicks<=60);
assert.ok(!soakOnly||(soakObserver==="minimal"&&soakMinutes>0&&retentionProbeMinutes===0));
await fs.mkdir(out,{recursive:true});
const run=await fs.mkdtemp(path.join(out,"run-")),execute=promisify(execFile);
// An immutable owned copy prevents a long-running QA window locking later build output.
const binary=path.join(run,"chat-relay-full-desktop.exe");await fs.copyFile(sourceBinary,binary);
const playwright=values.playwright?await import(pathToFileURL(path.resolve(values.playwright)).href):await import("playwright");
const {chromium}=playwright.default??playwright;
const ownerEpoch=randomUUID(),ids=["qa-session-one","qa-session-untitled","qa-session-thai"],initialScope="rel61-native-fixture";
const binaryHash=createHash("sha256").update(await fs.readFile(binary)).digest("hex");
const report={kind:"release-webview-authenticated-controlled-provider",startedAt:new Date().toISOString(),binary:{path:binary,sourcePath:sourceBinary,sha256:binaryHash},checks:{},screenshots:[],cycles:[],resources:[],commands:[],limitations:["Controlled provider states are not real Core job/authority faults.","CDP observer overhead is present in visible and lifecycle measurements.","Resident sums may double-count shared pages; private commit is separate.","Live installed Core continuity and real Changes authorization need separate integration evidence.","390px screenshots use WebView viewport emulation; the native minimum window width is 760px."]};
report.diagnostics=[];
const diagnose=(event,detail={})=>{if(report.diagnostics.length<120)report.diagnostics.push({event,at:new Date().toISOString(),...detail});};
let endpoint,child,closed=false,browser,page,minimalObserver,sequence=0,requests=0,scope=initialScope,denied=false,unavailable=new Set(),delaySnapshot=0,failSnapshot=false;
let connection="connected",sessionStatus="active",jobState="accepted",exitCode=null,activityCount=7,empty=false,outputSerial=0,quitCount=0,eventsSent=0,diffMode="normal";
let acceptanceSessions=null,acceptanceActivity=null,acceptanceJob=true;
const jobs=[{jobId:"qa-job",state:"accepted",exitCode:null,signal:null}];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const save=async()=>fs.writeFile(path.join(out,"webview-report.json"),JSON.stringify({...report,requests,eventsSent,quitCount},null,2)+"\n");
const until=async(work,label,ms=15000)=>{const end=Date.now()+ms;let error;while(Date.now()<end){if(closed)throw Error("GUI closed while "+label);try{const value=await work();if(value)return value;}catch(e){error=e;}await sleep(100);}throw Error(label+" timed out"+(error?": "+error.message:""));};
const record=(name,detail=true)=>{report.checks[name]=detail;};
const textOf=()=>page.locator("body").innerText();
const expectText=async(text)=>until(async()=>(await textOf()).includes(text),"visible "+text);
const absent=async(text)=>assert.equal((await textOf()).includes(text),false,"unexpected primary text "+text);
const tab=async(name)=>{await page.getByRole("tab",{name,exact:true}).click();await page.getByRole("tab",{name,exact:true}).getAttribute("aria-selected").then(v=>assert.equal(v,"true"));};
const invalidate=(action="fixture.change")=>{eventsSent++;endpoint.publish({type:"activity.progress",requestId:"qa-"+(++sequence),at:new Date().toISOString(),action});};
const activity=()=>acceptanceActivity??Array.from({length:Math.min(100,activityCount)},(_,i)=>({requestId:"event-"+i,at:new Date(Date.now()-i*1000).toISOString(),action:i===2?"fs.search.start":i%3===0?"fs.readMany":"terminal.exec",type:"tool",ok:i===2?false:true}));
function snapshot(context){
 const sessions=empty?[]:(acceptanceSessions??ids.map(id=>({taskSessionId:id,title:ids.indexOf(id)===0?"Fix Windows job exit handling":ids.indexOf(id)===1?"":"ตรวจสอบการแจ้งเตือนและข้อมูลล่าสุดของผู้ใช้งานที่มีชื่อยาวมาก",project:ids.indexOf(id)===2?"buddy-android":"chat-relay"}))).filter(session=>!unavailable.has(session.taskSessionId)).map(session=>({...session,status:sessionStatus}));
 const selected=sessions.find(s=>s.taskSessionId===context.input?.selectedId);
 jobs[0]={jobId:"qa-job",state:jobState,exitCode,signal:null};
 return {apiVersion:1,ownerEpoch,cursor:context.cursor,scopeId:scope,sessionAccess:denied?"unavailable":"available",
  sessions:denied?[]:sessions,selectedUnavailable:unavailable.has(context.input?.selectedId),
  detail:!denied&&selected?{...selected,workspace:{kind:"git",mode:"isolated",state:"ready",label:"feat/REL-61-full-gui-ux"},job:acceptanceJob?jobs[0]:null,jobs:acceptanceJob?jobs:[],activity:activity(),changes:["src/value.ts"],evidence:[],summary:"",indexState:"current",historyGap:false,detailPartial:false}:null,
  monitor:{agentName:"QA desktop",version:"1.9.0",connection,calls:eventsSent,errors:8,active:acceptanceJob&&jobState==="running"?1:0,uptimeSeconds:764,activity:denied||empty?[]:activity().slice(0,40).map(e=>({...e,time:"20:00:00",operation:e.action==="fs.readMany"?"Read 4 files":e.action==="fs.search.start"?"Search project files":"Run command",project:"chat-relay",status:e.ok?"done":"failed",durationMs:37}))},
  next:null,commands:Object.fromEntries(["job.output","changes.list","changes.diff","agent.quit"].map(action=>[action,{available:!denied||action==="agent.quit",reason:denied?"Access unavailable":"Available"}])),terminalEnabled:true};
}
async function capture(name,width=1440,height=800){
 await page.setViewportSize({width,height});
 await page.evaluate(()=>document.fonts.ready);
 const overflow=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
 assert.ok(overflow.scroll<=overflow.width+1,"Unintended horizontal overflow: "+name+" "+JSON.stringify(overflow));
 const file=path.join(out,name+".png");await page.screenshot({path:file});
 report.screenshots.push({name,file,width,height});
}
async function connect(){
 browser=await until(async()=>await chromium.connectOverCDP("http://127.0.0.1:"+port,{timeout:1200}),"WebView CDP",30000);
 page=await until(async()=>browser.contexts().flatMap(c=>c.pages()).find(p=>!p.isClosed()&&p.url().includes("tauri"))??browser.contexts().flatMap(c=>c.pages()).find(p=>!p.isClosed()),"WebView page");
 diagnose("connected",{port,url:page.url(),guiPid:child.pid});
 browser.on("disconnected",()=>diagnose("cdp-disconnected"));
 page.on("close",()=>diagnose("page-closed"));
 page.on("crash",()=>diagnose("page-crashed"));
 page.on("pageerror",error=>diagnose("page-error",{message:String(error.message).slice(0,1500)}));
 await page.locator("#session-title").waitFor({state:"visible",timeout:20000});
}
async function windowAction(operation){
 const {stdout}=await execute("powershell.exe",["-NoProfile","-NonInteractive","-File",fileURLToPath(new URL("./webview-window.ps1",import.meta.url)),"-GuiProcessId",String(child.pid),"-Binary",binary,"-Operation",operation],{windowsHide:true,timeout:10000,maxBuffer:8192});
 return JSON.parse(stdout.trim());
}
async function closeWindow(){
 const closedPage=page.waitForEvent("close",{timeout:10000});
 await windowAction("close");await closedPage;
 await until(async()=>!(await windowAction("inspect")).windows.length,"native window disposed");
 // Browser may take a moment to exit after the controller is destroyed.
 await browser.close().catch(()=>{});browser=null;page=null;
}
async function reopen(){
 const start=performance.now();invalidate("presentation.open");await connect();
 await expectText("Fix Windows job exit handling");
 return performance.now()-start;
}
async function sample(label){
 const value=await processTreeSnapshot(child.pid);
 report.resources.push({label,...value});await save();return value;
}
const server=net.createServer().listen(0,"127.0.0.1");await once(server,"listening");const port=server.address().port;await new Promise(r=>server.close(r));
const repo=path.join(run,"git");
await fs.mkdir(path.join(repo,"src"),{recursive:true});
const git=async args=>(await execute("git",["-C",repo,...args],{encoding:"utf8",windowsHide:true,maxBuffer:200000})).stdout;
await git(["init","-b","main"]);await git(["config","core.autocrlf","false"]);
await fs.writeFile(path.join(repo,"src/value.ts"),"export const value = 1;\n");
await fs.writeFile(path.join(repo,"removed.txt"),"old\n");
const stressSource=value=>Array.from({length:1500},(_,i)=>"export const value_"+i+" = "+value+";").join("\n")+"\n";
await fs.writeFile(path.join(repo,"src/stress.ts"),stressSource(0));
await git(["add","."]);await git(["-c","user.name=Relay QA","-c","user.email=qa@example.invalid","commit","-m","fixture"]);
await fs.writeFile(path.join(repo,"src/value.ts"),"export const value = 2;\nexport const ready = true;\n");
await fs.unlink(path.join(repo,"removed.txt"));await fs.writeFile(path.join(repo,"added.txt"),"new\n");
await fs.writeFile(path.join(repo,"src/stress.ts"),stressSource(1));
await git(["add","--intent-to-add","--","added.txt"]);
const realDiffs=Object.fromEntries(await Promise.all(["src/value.ts","added.txt","removed.txt","src/stress.ts"].map(async file=>[file,await git(["diff","--no-ext-diff","--no-textconv","--no-color","HEAD","--",file])])));
const fileMetadata=[{path:"src/value.ts",status:"modified",additions:2,deletions:1,binary:false},{path:"added.txt",status:"added",additions:1,deletions:0,binary:false},{path:"removed.txt",status:"deleted",additions:0,deletions:1,binary:false},{path:"src/stress.ts",status:"modified",additions:1500,deletions:1500,binary:false}];
try{
 endpoint=await createPresentationEndpoint({ownerEpoch,directory:path.join(run,"ipc"),snapshot:async context=>{
  requests++;if(delaySnapshot)await abortableDelay(delaySnapshot,undefined,{signal:context.signal});
  if(failSnapshot)throw Error("full_host_unavailable");
  return snapshot(context);
 },command:async({action,input})=>{
  report.commands.push({action,taskSessionId:input?.taskSessionId??null,at:new Date().toISOString()});
  if(action==="agent.quit"){assert.equal(input.confirmed,true);quitCount++;return {acknowledged:true};}
  assert.equal(input.taskSessionId,ids[0]);if(denied)throw Error("full_presentation_permission_denied");
  if(action==="job.output")return {text:redactPresentationText("Build output "+(++outputSerial)+"\naccess_token=synthetic-private-marker\n"+"line\n".repeat(3000)),nextSeq:outputSerial,hasMore:false,truncated:true,outputAvailable:true};
  if(action==="changes.list")return {taskSessionId:ids[0],workspaceId:"qa-workspace",state:diffMode==="unavailable"?"unavailable":"ready",reason:diffMode==="unavailable"?"Fixture diff source unavailable":"",observedAt:new Date().toISOString(),truncated:false,files:diffMode==="unavailable"?[]:fileMetadata};
  if(action==="changes.diff"&&diffMode==="binary")return {taskSessionId:ids[0],workspaceId:"qa-workspace",relativePath:input.relativePath,state:"unavailable",text:"",binary:true,additions:null,deletions:null,reason:"Binary file"};
  if(action==="changes.diff"){assert.ok(Object.hasOwn(realDiffs,input.relativePath));const metadata=fileMetadata.find(f=>f.path===input.relativePath),raw=realDiffs[input.relativePath];return {taskSessionId:ids[0],workspaceId:"qa-workspace",relativePath:input.relativePath,state:"ready",observedAt:new Date().toISOString(),text:redactPresentationText(raw),additions:metadata.additions,deletions:metadata.deletions,binary:false,truncated:raw.length>12000};}
  throw Error("full_presentation_permission_denied");
 }});
 const allowedEnv=new Set(["path","pathext","comspec","systemroot","windir","userprofile","temp","tmp","appdata","localappdata"]);
 const environment=Object.fromEntries(Object.entries(process.env).filter(([k])=>allowedEnv.has(k.toLowerCase())));
 child=spawn(binary,[],{windowsHide:false,stdio:"ignore",env:{...environment,RELAY_FULL_PRESENTATION_ENDPOINT:endpoint.bootstrap.endpoint,RELAY_FULL_PRESENTATION_TOKEN:endpoint.bootstrap.token,RELAY_FULL_PRESENTATION_EPOCH:ownerEpoch,RELAY_FULL_PRESENTATION_STATE:path.join(run,"view.json"),WEBVIEW2_USER_DATA_FOLDER:path.join(run,"webview"),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port}});
 child.on("exit",(code,signal)=>{closed={code,signal};diagnose("gui-exit",closed);});child.on("error",e=>{closed={error:e.code};diagnose("gui-error",closed);});
 if(soakOnly){
  jobState="running";activityCount=1000;
  minimalObserver=await until(()=>connectMinimalObserver(port),"fresh minimal WebView",30000);
  await until(()=>minimalObserver.evaluate("!![...document.querySelectorAll('.session-item')].find(el=>el.textContent.includes('Fix Windows job exit handling'))"),"initial session");
  await minimalObserver.evaluate("(()=>{const item=[...document.querySelectorAll('.session-item')].find(el=>el.textContent.includes('Fix Windows job exit handling'));item.click();return true})()");
  await until(()=>minimalObserver.evaluate("document.querySelector('#session-title')?.textContent.includes('Fix Windows job exit handling')"),"selected authorized session");
  await minimalObserver.evaluate("document.fonts.ready.then(()=>true)");
  record("freshMinimalObserverWithoutPlaywright",{nativePid:child.pid,playwrightAttachedBeforeMeasurement:false,observerDomainsEnabled:[]});
 }else{
 await connect();await expectText("Connected");await expectText("Untitled session");
 await page.locator(".session-item").filter({hasText:"Fix Windows job exit handling"}).click();
 await expectText("In progress");await absent(ids[0]);await capture("connected");
 record("titlesNoTechnicalPrefix");record("historicalErrorsDoNotMarkConnectionUnhealthy");
 assert.equal(await page.locator("#toggle-search").getAttribute("aria-expanded"),"false");
 await page.keyboard.press("/");await page.getByRole("textbox",{name:"Search activity",exact:true}).waitFor({state:"visible"});await page.keyboard.press("Escape");
 await page.getByRole("textbox",{name:"Search activity",exact:true}).waitFor({state:"hidden"});
 await page.getByRole("tab",{name:"Activity",exact:true}).focus();await page.keyboard.press("ArrowRight");
 assert.equal(await page.getByRole("tab",{name:"Changes",exact:true}).getAttribute("aria-selected"),"true");await tab("Activity");
 record("keyboardSearchAndTabs");
 await page.locator(".event-row").first().waitFor({state:"visible"});
 const languageContinuity=await page.evaluate(async()=>{
  const read=()=>[...document.querySelectorAll(".event-time")].map(el=>({at:el.getAttribute("datetime"),text:el.textContent}));
  const before=read(),NativeDateTimeFormat=Intl.DateTimeFormat;let created=0;
  Intl.DateTimeFormat=function(...args){created++;return new NativeDateTimeFormat(...args);};
  try{
   window.dispatchEvent(new Event("languagechange"));
   document.getElementById("tab-evidence").click();await new Promise(resolve=>requestAnimationFrame(resolve));
   document.getElementById("tab-activity").click();await new Promise(resolve=>requestAnimationFrame(resolve));
   const after=read(),options={hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false};
   return {before,after,created,expected:after.map(row=>new Date(row.at).toLocaleTimeString([],options))};
  }finally{Intl.DateTimeFormat=NativeDateTimeFormat;window.dispatchEvent(new Event("languagechange"));}
 });
 assert.ok(languageContinuity.before.length>0);assert.deepEqual(languageContinuity.after,languageContinuity.before);
 assert.deepEqual(languageContinuity.after.map(row=>row.text),languageContinuity.expected);assert.equal(languageContinuity.created,1);
 record("languageChangeTimestampContinuity",{rows:languageContinuity.after.length,formattersCreated:languageContinuity.created,localeParity:true});
 const fonts=await page.evaluate(()=>({thai:document.fonts.check('16px "LINE Seed Sans TH"'),inter:document.fonts.check('12px "Inter Variable"')}));assert.ok(fonts.thai&&fonts.inter);record("localFontsLoaded",fonts);
 await page.getByRole("button",{name:"Session details",exact:true}).click();await expectText("Waiting to start");await expectText(ids[0]);
 await page.getByRole("button",{name:"Copy session ID",exact:true}).click();
 record("technicalIdOnlyInDetails");
 const closeDetails=page.getByRole("button",{name:/Close details|Hide details/});if(await closeDetails.count())await closeDetails.first().click();
 else await page.getByRole("button",{name:"Session details",exact:true}).click();
 await page.locator(".event-row").first().click();await capture("event-selected");await page.getByRole("button",{name:/Close details|Hide details/}).first().click();
 await page.getByRole("button",{name:"Session details",exact:true}).click();
 for(const [state,code,label] of [["running",null,"Running"],["cancel-requested",null,"Cancelling…"],["cancelled",null,"Cancelled"],["exited",0,"Completed"],["exited",1,"Failed"],["exited",null,"Outcome unknown"],["outcome-unknown",null,"Outcome unknown"]]){
  jobState=state;exitCode=code;diagnose("job-state",{state,exitCode:code,label});invalidate();await expectText(label);
 }
 record("jobStatusSemantics");await page.getByRole("button",{name:"Close details",exact:true}).click();jobState="running";exitCode=null;invalidate();
 await tab("Changes");await expectText("src/value.ts");await expectText("export const value = 2");
 await capture("changes");await capture("changes-compact",1024,768);await capture("changes-narrow",390,844);
 record("realGitHunkRendered");await page.setViewportSize({width:1440,height:800});
 if(values["changes-edge-cases"]){
  const expand=async file=>{const item=page.getByRole("button",{name:file,exact:true});if(await item.getAttribute("aria-expanded")!=="true")await item.click();};
  await expand("added.txt");await until(async()=>(await page.locator(".diff-line.add .diff-code").allTextContents()).includes("new"),"real added hunk");assert.equal(await page.locator(".diff-line.add").count(),1);
  await expand("removed.txt");await until(async()=>(await page.locator(".diff-line.remove .diff-code").allTextContents()).includes("old"),"real deleted hunk");assert.equal(await page.locator(".diff-line.remove").count(),1);
  await expand("src/stress.ts");await expectText("Diff truncated");assert.ok(await page.locator(".diff-line").count()<=600);
  await tab("Activity");diffMode="binary";await tab("Changes");await expectText("Binary file");assert.equal(await page.locator(".diff-line").count(),0);
  await tab("Activity");diffMode="unavailable";await tab("Changes");await expectText("Changes unavailable");await expectText("Fixture diff source unavailable");assert.equal(await page.locator(".diff-line").count(),0);
  await tab("Activity");diffMode="normal";await tab("Changes");await expectText("src/value.ts");
  record("changesAddedDeletedTruncatedBinaryUnavailable",{realGitTextFiles:true,syntheticBinaryAndUnavailableStates:true});
 }
 await tab("Output");await expectText("[redacted]");await absent("synthetic-private-marker");await capture("output");record("boundedRedactedOutput");
 await page.locator(".panel-scroll").evaluate(el=>el.scrollTop=200);
 await sleep(250);
 const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("relay-full-view:v1")));
 assert.equal(saved.selectedId,ids[0]);assert.equal(saved.tab,"Output");assert.ok(JSON.stringify(saved).length<=2048);assert.equal(JSON.stringify(saved).includes("Build output"),false);
 record("smallMetadataOnlyPersistence");
 await sample("visible-warm");
 const immediateScroll=await page.locator(".panel-scroll").evaluate(el=>new Promise((resolve,reject)=>{
  let timer;
  const changed=()=>queueMicrotask(()=>{
   clearTimeout(timer);
   const value=JSON.parse(localStorage.getItem("relay-full-view:v1"));
   resolve({top:el.scrollTop,saved:value?.scroll?.Output});
  });
  el.addEventListener("scroll",changed,{once:true});
  timer=setTimeout(()=>{el.removeEventListener("scroll",changed);reject(Error("changed scroll event missing"));},3000);
  el.scrollTop=337;
 }));
 assert.equal(immediateScroll.top,337);assert.equal(immediateScroll.saved,immediateScroll.top,"changed scroll is durable before native close without a debounce delay");
 await closeWindow();await sleep(1200);await sample("tray-settled");const requestsBeforeClose=requests;
 for(let i=0;i<10;i++)invalidate();await sleep(500);assert.equal(requests,requestsBeforeClose,"Hidden UI must not request snapshots");
 record("hiddenHasNoSnapshotWork");
 const reopenMs=await reopen();await expectText("[redacted]");assert.equal(await page.getByRole("tab",{name:"Output",exact:true}).getAttribute("aria-selected"),"true");
 const scroll=await until(async()=>{const value=await page.locator(".panel-scroll").evaluate(el=>el.scrollTop);return value===immediateScroll.top?value:false;},"exact output scroll restored after native X");
 record("restoredSessionTabScroll",{reopenMs,scroll,expectedScroll:immediateScroll.top,changedScrollPersistedSynchronously:true});await sample("reopened");
 for(let i=0;i<cycles;i++){
  await closeWindow();invalidate();const began=performance.now();
  invalidate("presentation.open");invalidate("presentation.open");invalidate("presentation.open");await connect();await expectText("Fix Windows job exit handling");
  const windows=await windowAction("inspect");assert.equal(windows.windows.length,1);
  report.cycles.push({cycle:i+1,reopenMs:performance.now()-began,windows:windows.windows.length});
  if((i+1)%5===0){await sample("cycle-"+(i+1));await save();}
 }
 assert.equal(report.cycles.length,cycles);record("closeReopenCyclesSingleWindow",cycles);
 await tab("Activity");await capture("connected-compact",1024,768);await capture("connected-narrow",390,844);await page.setViewportSize({width:1440,height:800});
 connection="disconnected";invalidate();await expectText("Relay offline");await capture("offline");record("relayOfflineIndependentOfHost");
 connection="connected";invalidate();await expectText("Connected");
 failSnapshot=true;invalidate();await expectText("Agent unavailable");await expectText("Last known data");await expectText("Fix Windows job exit handling");record("retainedSnapshotMarkedStale");
 failSnapshot=false;invalidate();await expectText("Connected");
 unavailable.add(ids[0]);invalidate();await until(async()=>!(await textOf()).includes("Fix Windows job exit handling"),"deleted selection cleared");
 assert.equal((await page.evaluate(()=>JSON.parse(localStorage.getItem("relay-full-view:v1"))))?.selectedId??null,null);record("unavailableSelectionCleared");
 unavailable.clear();invalidate();await page.locator(".session-item").filter({hasText:"Fix Windows job exit handling"}).click();await expectText("In progress");
 denied=true;invalidate();await until(async()=>!(await textOf()).includes("Fix Windows job exit handling"),"denial clears private title");
 record("deniedScopeClearsPrivateView");denied=false;scope="rel61-new-scope";invalidate();await expectText("Select a session");record("changedScopeDoesNotRestoreSelection");
 failSnapshot=true;await closeWindow();invalidate("presentation.open");await connect();await expectText("Agent unavailable");await expectText("Activity unavailable");await absent("Last known data");await capture("error");
 failSnapshot=false;invalidate();await expectText("Connected");record("hostReadFailureAndRecovery");
 empty=true;invalidate();await expectText("No sessions yet");await expectText("No activity yet");
 await closeWindow();invalidate("presentation.open");await connect();await expectText("No sessions yet");await expectText("No activity yet");await capture("empty");empty=false;invalidate();
 await page.locator(".session-item").filter({hasText:"Fix Windows job exit handling"}).click();
 delaySnapshot=6000;await closeWindow();invalidate("presentation.open");await connect();
 await page.getByLabel("Loading activity",{exact:true}).waitFor({state:"visible"});await capture("loading");delaySnapshot=0;
 await expectText("Fix Windows job exit handling");await tab("Activity");
 await page.getByRole("button",{name:"Search activity",exact:true}).click();
 const search=page.getByRole("textbox").first();await search.fill("no-such-activity-rel61");await expectText("No matching activity");await capture("search-empty");await search.fill("");
 const expectedScreenshots=["connected","event-selected","changes","changes-compact","changes-narrow","output","connected-compact","connected-narrow","offline","error","empty","loading","search-empty"];
 assert.deepEqual([...new Set(report.screenshots.map(s=>s.name))].sort(),expectedScreenshots.sort());record("allThirteenVisualTuplesCaptured",report.screenshots.length);
 await page.getByRole("button",{name:"Agent menu",exact:true}).click();await page.getByRole("button",{name:"Quit agent",exact:true}).click();await page.getByRole("button",{name:"Cancel",exact:true}).click();assert.equal(quitCount,0);record("quitCancelNoShutdown");
 if(values["acceptance-details"]){
  const primaryTitle="Fix Windows job exit handling",duplicateTitle="Review notification handling";
  const thaiTitle="ตรวจสอบการแจ้งเตือนและข้อมูลล่าสุดของผู้ใช้งานที่มีชื่อยาวมาก";
  const oldScope=scope,untitledUpdatedAt="2026-11-30T03:05:06Z";
  const sourceActivity=[
   {requestId:"acceptance-read",action:"fs.readMany",operation:"Read 4 files · 1KB",path:"src/main.ts",ok:true},
   {requestId:"acceptance-search",action:"fs.search",operation:"Search project files",path:"src",ok:true},
   {requestId:"acceptance-git",action:"terminal.exec",operation:"Review Git status",path:"workspace",ok:true},
   {requestId:"acceptance-build",action:"build.run",operation:"Build app",path:"app",ok:true},
   {requestId:"acceptance-tests",action:"test.run",operation:"Run tests",path:"test",ok:true},
   {requestId:"acceptance-shell",action:"terminal.exec",operation:"npm test --silent",path:"workspace",ok:true},
   {requestId:"acceptance-search-failed",action:"fs.search.start",operation:"Search project files",path:"src/missing.ts",ok:false,durationMs:17}
  ].map((event,index)=>({...event,type:"tool.completed",at:new Date(Date.UTC(2026,10,30,3,4,index)).toISOString()}));
  acceptanceSessions=[
   {taskSessionId:ids[0],title:primaryTitle,project:"chat-relay",createdAt:"2026-11-30T03:00:00Z"},
   {taskSessionId:ids[1],title:"",project:"chat-relay",createdAt:"2026-11-30T03:04:05Z",updatedAt:untitledUpdatedAt},
   {taskSessionId:ids[2],title:thaiTitle,project:"buddy-android",createdAt:"2026-11-30T03:06:00Z"},
   {taskSessionId:"qa-duplicate-alpha",title:duplicateTitle,project:"client-alpha",createdAt:"2026-11-30T03:07:00Z"},
   {taskSessionId:"qa-duplicate-beta",title:duplicateTitle,project:"client-beta",createdAt:"2026-11-30T03:08:00Z"}
  ];
  acceptanceActivity=sourceActivity;acceptanceJob=true;sessionStatus="active";jobState="accepted";exitCode=null;
  await page.setViewportSize({width:1440,height:800});await tab("Activity");
  if(await page.locator("#toggle-search").getAttribute("aria-expanded")==="true")await page.locator("#toggle-search").click();
  invalidate();await until(async()=>await page.locator(".session-item").count()===5,"authored session fixtures");
  const header=()=>page.locator("#session-title"),inspector=()=>page.locator("#inspector");
  const exactText=async(locator,text)=>until(async()=>(await locator.textContent())?.trim()===text,"scoped text "+text);
  const closeInspector=async()=>{const button=page.getByRole("button",{name:"Close details",exact:true});if(await button.count())await button.click();};
  const openSessionDetails=async()=>{await closeInspector();await page.getByRole("button",{name:"Session details",exact:true}).click();await inspector().waitFor({state:"visible"});};
  const selectPrimary=async()=>{await closeInspector();await page.getByRole("button",{name:primaryTitle,exact:true}).click();await exactText(header(),primaryTitle);};
  const copyAndVerifyId=async expectedId=>{
   await openSessionDetails();await exactText(inspector().locator(".identifier").first(),expectedId);
   await page.getByRole("button",{name:"Copy session ID",exact:true}).click();
   await exactText(inspector().locator(".copy-notice"),"Session ID copied");
   // Never print, persist or include the actual clipboard value in a failure.
   const literal="'"+expectedId.replaceAll("'","''")+"'";
   const script="$ErrorActionPreference='Stop'; try { $candidate = Get-Clipboard -Raw; if ($candidate -ceq "+literal+") { 'matches' } else { 'mismatch' } } catch { 'mismatch' }";
   const {stdout}=await execute("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{windowsHide:true,timeout:10000,maxBuffer:1024});
   assert.equal(stdout.trim(),"matches","Copied session ID did not match the authorized fixture ID");
   await closeInspector();
  };
  const duplicateRows=page.locator(".session-item").filter({hasText:duplicateTitle});assert.equal(await duplicateRows.count(),2);
  for(const [project,id] of [["client-alpha","qa-duplicate-alpha"],["client-beta","qa-duplicate-beta"]]){
   const row=duplicateRows.filter({hasText:project});assert.equal(await row.count(),1);await row.click();await exactText(header(),duplicateTitle);
   await exactText(page.locator(".session-meta .project-name"),project);await copyAndVerifyId(id);
  }
  const untitled=page.getByRole("button",{name:"Untitled session",exact:true});
  const expectedTime=await page.evaluate(value=>new Date(value).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}),untitledUpdatedAt);
  assert.ok((await untitled.locator(".session-sub .project-name").innerText()).includes(expectedTime));
  await untitled.click();await exactText(header(),"Untitled session");
  const thaiRow=page.getByRole("button",{name:thaiTitle,exact:true});assert.equal(await thaiRow.getAttribute("title"),thaiTitle);await thaiRow.click();await exactText(header(),thaiTitle);
  await page.setViewportSize({width:390,height:844});await exactText(header(),thaiTitle);
  const narrow=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,title:document.querySelector("#session-title")?.textContent}));
  assert.equal(narrow.title,thaiTitle);assert.ok(narrow.scroll<=narrow.width+1,"Long Thai heading overflow");
  await page.setViewportSize({width:1440,height:800});await selectPrimary();
  const sidebarText=await page.locator(".sidebar").innerText();for(const session of acceptanceSessions)assert.equal(sidebarText.includes(session.taskSessionId),false,"Technical ID leaked into session list");
  record("acceptanceSessionTitlesCopyAndThai",{duplicateProjects:2,exactClipboardComparisons:2,untitledTimestamp:true,longThaiNarrow:true});

  const expectedLabels=["Read 4 files","Search project files","Check Git status","Build app","Run tests","Run command","Search failed"].sort();
  await until(async()=>JSON.stringify((await page.locator(".event-row").evaluateAll(rows=>rows.map(row=>row.getAttribute("aria-label")))).sort())===JSON.stringify(expectedLabels),"trusted activity labels");
  assert.equal(await page.locator(".event-row[data-status=issue]").count(),1);
  assert.equal(/completed|succeeded|success/i.test((await page.locator(".event-row").allTextContents()).join("\n")),false,"Routine success badges returned");
  await page.getByRole("button",{name:"Search failed",exact:true}).click();await exactText(inspector().locator(".detail-result"),"Call failed");
  assert.ok((await inspector().locator(".detail-code").innerText()).includes("fs.search.start"));
  assert.ok((await inspector().locator(".detail-code").innerText()).includes("src/missing.ts"));
  await exactText(page.locator("#session-state"),"In progress");await closeInspector();
  record("acceptanceTrustedActivityAndFailureDetails",{labels:expectedLabels,neutralShellIntent:true,failedCallDoesNotChangeSession:true});

  await openSessionDetails();
  const sessionStates=[["active","In progress"],["pending","Pending"],["running","Running"],["blocked","Blocked"],["ready-for-review","Ready for review"],["completed","Completed"],["failed","Failed"],["cancelled","Cancelled"],["outcome-unknown","Outcome unknown"],["unrecognized-session-state","Unknown"]];
  for(const [state,label] of sessionStates){
   sessionStatus=state;invalidate();await exactText(page.locator("#session-state"),label);
   await exactText(page.getByRole("button",{name:primaryTitle,exact:true}).locator(".session-sub > span:last-child"),label);
   await exactText(inspector().locator(".detail-result"),label);
  }
  record("acceptanceSessionStatusAcrossViews",{states:sessionStates.map(([state])=>state),views:["sidebar","header","Details"]});
  sessionStatus="active";invalidate();await exactText(page.locator("#session-state"),"In progress");
  const currentJob=inspector().locator("dt").filter({hasText:/^Current job$/}).locator("xpath=following-sibling::dd[1]");
  const jobCases=[["accepted",null,"Waiting to start"],["running",null,"Running"],["cancel-requested",null,"Cancelling…"],["cancelled",null,"Cancelled"],["exited",0,"Completed"],["exited",1,"Failed"],["exited",null,"Outcome unknown"],["accepted",null,"Waiting to start"],["outcome-unknown",null,"Outcome unknown"]];
  for(const [state,code,label] of jobCases){
   jobState=state;exitCode=code;invalidate();await exactText(currentJob,label);
   await exactText(page.locator("#session-state"),"In progress");await exactText(inspector().locator(".detail-result"),"In progress");
  }
  record("acceptanceJobStatusScoped",{cases:jobCases.length,sessionRemainsActive:true});
  acceptanceJob=false;acceptanceActivity=[{requestId:"acceptance-monitor",action:"session.observed",type:"tool.completed",at:"2026-11-30T03:10:00Z",ok:true}];invalidate();
  await until(async()=>await currentJob.count()===0,"monitoring session has no job");await exactText(page.locator("#session-state"),"In progress");await closeInspector();
  await page.getByRole("button",{name:"Start monitoring",exact:true}).waitFor({state:"visible"});await tab("Output");await expectText("No job output");
  acceptanceJob=true;jobState="exited";exitCode=0;sessionStatus="completed";acceptanceActivity=sourceActivity;invalidate();await exactText(page.locator("#session-state"),"Completed");
  await exactText(page.locator(".output-toolbar > span"),"Completed");await tab("Evidence");await exactText(page.locator("#panel-evidence .empty-view h2"),"Not verified");
  record("acceptanceMonitoringAndEvidence",{monitoringFixture:"active session without a job",completedDoesNotVerify:true});
  sessionStatus="active";jobState="running";exitCode=null;invalidate();await exactText(page.locator("#session-state"),"In progress");await tab("Activity");

  for(const [state,label] of [["reconnecting","Reconnecting"],["","Unknown"],["connected","Connected"]]){
   connection=state;invalidate();await exactText(page.locator("#connection-label"),label);
  }
  await page.getByRole("button",{name:"Search sessions",exact:true}).click();
  const sessionSearch=page.getByRole("searchbox",{name:"Find a session",exact:true});await sessionSearch.fill("no-such-session-acceptance");
  await exactText(page.locator(".sidebar-empty"),"No matching sessions");await exactText(header(),primaryTitle);
  await sessionSearch.fill("");await page.getByRole("button",{name:"Search sessions",exact:true}).click();
  await page.getByRole("tab",{name:"Activity",exact:true}).focus();await page.keyboard.press("ArrowRight");
  const changesTab=page.getByRole("tab",{name:"Changes",exact:true});assert.equal(await changesTab.getAttribute("aria-selected"),"true");assert.equal(await changesTab.evaluate(element=>element===document.activeElement),true);
  await tab("Activity");record("acceptanceConnectionSearchAndFocus",{controlledRelayStates:["reconnecting","unknown","connected"],sessionSearchMiss:true,keyboardTabFocus:true});

  await closeWindow();
  acceptanceActivity=[...sourceActivity,{requestId:"acceptance-hidden",action:"fs.readMany",operation:"Read 9 files",path:"hidden-update.txt",type:"tool.completed",at:"2026-11-30T03:11:00Z",ok:true}];
  invalidate();invalidate("presentation.open");await connect();await exactText(header(),primaryTitle);
  await page.getByRole("button",{name:"Read 9 files",exact:true}).waitFor({state:"visible"});assert.equal(await page.getByRole("button",{name:"Read 9 files",exact:true}).count(),1);
  assert.equal((await windowAction("inspect")).windows.length,1);record("acceptanceFreshActivityAfterReopen");
  await closeWindow();unavailable.add(ids[0]);invalidate("presentation.open");await connect();
  await exactText(header(),"Select a session");await expectText("Session unavailable");await absent(primaryTitle);
  assert.equal(await page.evaluate(()=>localStorage.getItem("relay-full-view:v1")),null);
  unavailable.clear();invalidate();await selectPrimary();
  assert.equal((await page.evaluate(()=>JSON.parse(localStorage.getItem("relay-full-view:v1"))))?.selectedId,ids[0]);
  await closeWindow();scope="rel61-acceptance-other-scope";invalidate("presentation.open");await connect();
  await exactText(page.locator("#connection-label"),"Connected");await exactText(header(),"Select a session");assert.equal(await page.evaluate(()=>localStorage.getItem("relay-full-view:v1")),null);
  await selectPrimary();await tab("Output");await expectText("[redacted]");denied=true;invalidate();
  await expectText("Access unavailable. Local view cleared.");await absent("Build output");assert.equal(await page.locator("#output-text").count(),0);
  assert.equal(await page.evaluate(()=>localStorage.getItem("relay-full-view:v1")),null);
  record("acceptanceHiddenSelectionScopeAndDenial",{unavailableAcrossReopen:true,changedScopeAcrossReopen:true,loadedOutputClearedOnDenial:true});

  denied=false;unavailable.clear();scope=oldScope;acceptanceSessions=null;acceptanceActivity=null;acceptanceJob=true;
  sessionStatus="active";jobState="running";exitCode=null;connection="connected";invalidate();await selectPrimary();await tab("Activity");
  for(const viewName of ["Activity","Changes","Output","Evidence"]){
   await tab(viewName);if(viewName==="Changes")await expectText("src/value.ts");if(viewName==="Output")await expectText("[redacted]");if(viewName==="Evidence")await expectText("Not verified");
   assert.equal(await page.locator("textarea,[contenteditable=true],input:not([type=search]):not(#event-search)").count(),0,"Mutation input appeared in "+viewName);
   const mutationButtons=await page.locator("button").evaluateAll(buttons=>buttons.filter(button=>!button.classList.contains("event-row")&&/^(Apply|Revert|Start job|Cancel job|Run command|Execute)$/i.test(button.textContent.trim())).map(button=>button.textContent.trim()));
   assert.deepEqual(mutationButtons,[],"Mutation button appeared in "+viewName);
  }
  await tab("Activity");record("acceptanceNoMutationAffordances");
 }
 if(retentionProbeMinutes){
  await tab("Activity");activityCount=1000;invalidate();await until(async()=>(await page.locator(".event-row").count())===100,"full retained activity window");
  const heap=async()=>{if(!page)return null;const session=await page.context().newCDPSession(page);try{return {heap:await session.send("Runtime.getHeapUsage"),dom:await session.send("Memory.getDOMCounters")};}finally{await session.detach();}};
  report.retentionProbe={phaseMinutes:retentionProbeMinutes,phases:[],purpose:"Same native process and fixed Activity workload: attached / fully detached CDP / reattached; no forced GC."};
  for(const label of ["attached-before","detached","attached-after"]){
   if(label==="detached"){await browser.close();browser=null;page=null;assert.equal((await windowAction("inspect")).windows.length,1);}
   if(label==="attached-after"){await connect();await expectText("Fix Windows job exit handling");}
   const phase={label,startedAt:new Date().toISOString(),requestsBefore:requests,eventsBefore:eventsSent,heapBefore:await heap(),samples:[]};report.retentionProbe.phases.push(phase);
   phase.samples.push(await sample("probe-"+label+"-start"));const began=Date.now(),end=began+retentionProbeMinutes*60000;let nextSample=began+30000;
   while(Date.now()<end){activityCount++;invalidate();await sleep(Math.min(1000,Math.max(0,end-Date.now())));if(Date.now()>=nextSample){phase.samples.push(await sample("probe-"+label+"-"+Math.round((Date.now()-began)/1000)));nextSample+=30000;}}
   phase.heapAfter=await heap();phase.elapsedMs=Date.now()-began;phase.requestsAfter=requests;phase.eventsAfter=eventsSent;phase.finishedAt=new Date().toISOString();await save();console.log(JSON.stringify({phase:"retention-probe",label,elapsedMs:phase.elapsedMs,requests:phase.requestsAfter-phase.requestsBefore}));
  }
  record("retentionObserverComparisonRecorded");
 }
 }
 let soakStart=0,soakUntil=0,turn=0,peakDom=0;
 if(soakMinutes){
  if(soakObserver==="minimal"&&!minimalObserver){await closeWindow();await sleep(1200);invalidate("presentation.open");minimalObserver=await until(()=>connectMinimalObserver(port),"fresh minimal WebView",30000);await until(()=>minimalObserver.evaluate("document.querySelector('#session-title')?.textContent.includes('Fix Windows job exit handling')"),"restored minimal session");}
  soakStart=Date.now();soakUntil=soakStart+soakMinutes*60000;
  report.soak={startedAt:new Date().toISOString(),requestedMinutes:soakMinutes,observer:soakObserver,tabTicks:soakTabTicks,startCounters:minimalObserver?await minimalObserver.counters():null,samples:[]};await save();
  while(Date.now()<soakUntil){
   activityCount=1000+turn;invalidate();turn++;
   if(turn%soakTabTicks===0){
    const tabName=["Activity","Changes","Output","Evidence"][Math.floor(turn/soakTabTicks)%4];let metrics,counters=null;
    if(minimalObserver){
     await minimalObserver.evaluate("(()=>{const name="+JSON.stringify(tabName)+";const item=[...document.querySelectorAll('[role=tab]')].find(el=>el.textContent.trim().startsWith(name));if(!item)throw Error('missing tab');item.click();return true})()");
     await until(()=>minimalObserver.evaluate("document.querySelector('[role=tab][aria-selected=true]')?.textContent.trim().startsWith("+JSON.stringify(tabName)+")"),"selected "+tabName);
     if(tabName==="Changes"){
      await until(()=>minimalObserver.evaluate("!!document.querySelector('button.file-heading[aria-label=\"src/stress.ts\"]')"),"stress file");
      await minimalObserver.evaluate("(()=>{const item=document.querySelector('button.file-heading[aria-label=\"src/stress.ts\"]');if(item.getAttribute('aria-expanded')!=='true')item.click();return true})()");
      await until(()=>minimalObserver.evaluate("document.body.textContent.includes('value_')"),"stress hunk");
     }
     metrics=await minimalObserver.evaluate("({activityRows:document.querySelectorAll('.event-row').length,diffRows:document.querySelectorAll('.diff-line').length,dom:document.querySelectorAll('*').length})");
     counters=await minimalObserver.counters();
    }else{
     await tab(tabName);
     if(tabName==="Changes"){const stressFile=page.getByRole("button",{name:"src/stress.ts",exact:true});if(await stressFile.getAttribute("aria-expanded")!=="true")await stressFile.click();await expectText("value_");}
     metrics={activityRows:await page.locator(".event-row").count(),diffRows:await page.locator(".diff-line").count(),dom:await page.locator("*").count()};
    }
    const sampleValue=await sample("soak-"+turn);
    const {activityRows,diffRows,dom}=metrics;assert.ok(activityRows<=100,"Activity retention exceeded");assert.ok(diffRows<=600,"Diff DOM retention exceeded");peakDom=Math.max(peakDom,dom);
    report.soak.samples.push({elapsedMs:Date.now()-soakStart,tab:tabName,dom,activityRows,diffRows,counters,requests,rssBytes:sampleValue.rssBytes,privateBytes:sampleValue.privateBytes,privateWorkingSetBytes:sampleValue.privateWorkingSetBytes});
    console.log(JSON.stringify({phase:"soak",elapsedSeconds:Math.round((Date.now()-soakStart)/1000),dom,eventsSent}));
   }
   await sleep(Math.min(1000,Math.max(0,soakUntil-Date.now())));
  }
  report.soak.finishedAt=new Date().toISOString();report.soak.elapsedMs=Date.now()-soakStart;report.soak.finishCounters=minimalObserver?await minimalObserver.counters():null;report.soak.peakDom=peakDom;report.soak.events=turn;
  assert.ok(report.soak.elapsedMs>=soakMinutes*60000,"Requested soak duration not reached");record("boundedStreamDuration",{elapsedMs:report.soak.elapsedMs,events:turn,peakDom});
 }
 const idleBefore=await sample("idle-before");await sleep(5000);const idleAfter=await sample("idle-after");report.idle=compareProcessSnapshots(idleBefore,idleAfter);
 if(minimalObserver){await minimalObserver.close();minimalObserver=null;await connect();}
 await page.getByRole("button",{name:"Agent menu",exact:true}).click();await page.getByRole("button",{name:"Quit agent",exact:true}).click();await page.getByRole("dialog").getByRole("button",{name:"Quit agent",exact:true}).click().catch(error=>{if(!quitCount)throw error;});
 const quitDeadline=Date.now()+10000;while(!quitCount&&Date.now()<quitDeadline)await sleep(50);assert.equal(quitCount,1,"confirmed quit request");
 record("explicitQuitOnlyOnce");
 const exitDeadline=Date.now()+15000;while(!closed&&Date.now()<exitDeadline)await sleep(50);
 assert.deepEqual(closed,{code:0,signal:null},"Confirmed Quit must exit the native monitor without harness termination");
 let remaining;const cleanupDeadline=Date.now()+15000;
 do{remaining=await remainingProcessIdentities(idleAfter.processes.map(({pid,birth})=>({pid,birth})));if(!remaining.remaining.length&&!remaining.unknown.length)break;await sleep(250);}while(Date.now()<cleanupDeadline);
 assert.deepEqual(remaining.remaining,[],"Owned GUI processes remain after Quit");assert.deepEqual(remaining.unknown,[]);
 record("nativeGracefulExitAndOwnedTreeStopped");report.status="passed";
}catch(error){
 report.status="failed";report.error={message:String(error.message).slice(0,1800),stack:String(error.stack).slice(0,3000)};
 report.failureState={guiExit:closed,pageClosed:page?.isClosed()??null,browserConnected:browser?.isConnected()??null};
 if(child&&!closed)try{report.failureState.nativeWindows=await windowAction("inspect");}catch(inspectError){report.failureState.inspectError=String(inspectError.message).slice(0,1000);}
 if(page&&!page.isClosed())try{await page.screenshot({path:path.join(out,"failure.png"),timeout:3000});}catch{}
 process.exitCode=1;
}
finally{
 // Evidence I/O must not prevent disposal of an owned observer, GUI or provider.
 const cleanup=async(label,action)=>{try{await action();}catch(error){
  (report.cleanupErrors??=[]).push({label,message:String(error.message).slice(0,1000)});report.status="failed";process.exitCode=1;
 }};
 await cleanup("save-before-cleanup",save);
 await cleanup("minimal-observer",async()=>minimalObserver?.close());
 await cleanup("playwright",async()=>browser?.close());
 if(child&&!closed)await cleanup("owned-native-child",async()=>{child.kill();await sleep(500);});
 await cleanup("controlled-provider",async()=>endpoint?.close());
 report.finishedAt=new Date().toISOString();await cleanup("save-after-cleanup",save);
 console.log(JSON.stringify({status:report.status,checks:Object.keys(report.checks).length,report:path.join(out,"webview-report.json"),error:report.error?.message,cleanupErrors:report.cleanupErrors}));
}
