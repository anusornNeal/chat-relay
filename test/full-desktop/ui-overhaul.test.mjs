import test from "node:test";
import assert from "node:assert/strict";
import {createPresentationModel,normalizeSnapshot,jobLabel} from "../../apps/full-desktop/src/model.mjs";
import {activityView,connectionView,diffLines,durationLabel,sessionLabel,verificationLabel} from "../../apps/full-desktop/src/format.mjs";
import {createViewStateStore} from "../../apps/full-desktop/src/view-state.mjs";
import {fixtureSnapshot} from "../../apps/full-desktop/src/fixture.mjs";

function raw(scopeId="scope-a"){
  const value=fixtureSnapshot();
  return {...value,scopeId,detail:value.sessions[0],commands:{"changes.list":{available:true},"changes.diff":{available:true}}};
}
const list=(taskSessionId="fixture-rel-52")=>({taskSessionId,workspaceId:"workspace-a",state:"ready",observedAt:"2026-11-30T00:00:00Z",files:[{path:"src/app.ts",status:"modified",additions:2,deletions:1}],truncated:false});
test("human copy separates session, job, connection and tool outcome",()=>{
  for(const [state,label] of Object.entries({active:"In progress",pending:"Pending",running:"Running",blocked:"Blocked","ready-for-review":"Ready for review",completed:"Completed",failed:"Failed",cancelled:"Cancelled","outcome-unknown":"Outcome unknown"}))assert.equal(sessionLabel(state),label);
  assert.equal(sessionLabel("active"),"In progress");
  assert.equal(sessionLabel("observing"),"Monitoring");
  assert.equal(sessionLabel("invented"),"Unknown");
  assert.equal(jobLabel({state:"accepted"}),"Waiting to start");
  assert.equal(jobLabel({state:"exited",exitCode:0}),"Completed");
  assert.equal(jobLabel({state:"exited",exitCode:0,signal:"SIGTERM"}),"Failed");
  assert.equal(jobLabel({state:"exited"}),"Outcome unknown");
  assert.equal(jobLabel({state:"cancel-requested"}),"Cancelling…");
  assert.equal(jobLabel({state:"cancelled"}),"Cancelled");assert.equal(jobLabel({state:"running"}),"Running");assert.equal(jobLabel({state:"bogus"}),"Unknown");
  assert.equal(connectionView("connected",{connection:"connected",errors:999}).label,"Connected");
  assert.equal(connectionView("connected",{connection:"disconnected"}).label,"Relay offline");
  assert.equal(connectionView("connected",{connection:"reconnecting"}).label,"Reconnecting");
  assert.equal(connectionView("connected",null).label,"Unknown");
  assert.equal(connectionView("disconnected",{connection:"connected"}).label,"Agent unavailable");
  assert.equal(verificationLabel("pass"),"Passed");assert.equal(verificationLabel("fail"),"Failed");assert.equal(verificationLabel("blocked"),"Blocked");assert.equal(verificationLabel("not-run"),"Not run");assert.equal(verificationLabel("unknown"),"Outcome unknown");
  assert.equal(durationLabel(764),"12m 44s");
  assert.equal(durationLabel(3665),"1h 1m");
});
test("titles and action copy preserve authored content without inferred shell intent",()=>{
  const value=raw();value.sessions[0].title="แก้ไข API · Preserve my title";
  assert.equal(normalizeSnapshot(value).sessions[0].title,value.sessions[0].title);
  value.sessions[0].title="  ";
  assert.equal(normalizeSnapshot(value).sessions[0].title,"Untitled session");
  assert.equal(activityView({action:"terminal.exec",operation:"Run release tests because shell contains npm test"}).title,"Run command");
  assert.equal(activityView({action:"terminal.exec",operation:"Review Git status"}).title,"Check Git status");
  assert.equal(activityView({action:"fs.search",ok:false}).title,"Search failed");
  assert.equal(activityView({action:"full.workspace.read",ok:true}).title,"Read workspace files");
  assert.equal(activityView({action:"full.private.unknown",ok:true}).title,"Tool activity");
  assert.equal(activityView({action:"fs.readMany",operation:"Read 4 files · 1KB"}).title,"Read 4 files");
  assert.equal(activityView({action:"fs.search.start",operation:"Search project files"}).title,"Search project files");
  assert.equal(activityView({action:"build.run",ok:true}).title,"Build app");
  assert.equal(activityView({action:"test.run",ok:true}).title,"Run tests");
  assert.equal(activityView({action:"terminal.exec",operation:"Run tests",ok:true}).title,"Run command","a freeform label cannot turn a generic shell action into test evidence");
  assert.equal(activityView({action:"full.job.start",operation:"npm test"}).title,"Start job");
});
test("view persistence is bounded, scope-bound and contains no content",()=>{
  const data=new Map(),storage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
  const store=createViewStateStore(storage);
  store.write("scope-a","session-a","Changes",{Activity:42,Changes:123,Output:Infinity,workspace:"C:/secret"});
  const text=[...data.values()][0];assert.ok(text.length<2048);assert.doesNotMatch(text,/workspace|secret/);
  assert.deepEqual(store.read("scope-a"),{scopeId:"scope-a",selectedId:"session-a",tab:"Changes",scroll:{Activity:42,Changes:123,Output:0,Evidence:0}});
  assert.equal(store.read("scope-b"),null);assert.equal(data.size,0);
  store.write("scope-a","session-a","Output");store.clear();assert.equal(store.read("scope-a"),null);
  storage.setItem("relay-full-view:v1","x".repeat(4096));assert.equal(store.read("scope-a"),null);assert.equal(data.size,0);
});
test("authorized scope restores tab and an unavailable session clears saved state",async()=>{
  let value=raw(),clears=0;
  const model=createPresentationModel({snapshot:async()=>value,restoreSelection:()=>value.sessions[0].taskSessionId,restoreTab:()=>"Changes",rememberSelection:(_scope,id)=>{if(!id)clears++;}});
  await model.refresh();assert.equal(model.state.tab,"Changes");assert.equal(model.state.selectedId,"fixture-rel-52");
  value={...value,selectedUnavailable:true,detail:null};
  await model.refresh();assert.equal(model.state.selectedId,null);assert.equal(model.state.tab,"Activity");assert.equal(clears,1);
});
test("Changes are captured read-only data, unrelated activity never reruns Git or drops an in-flight read",async()=>{
  let value=raw(),finish;const calls=[];
  const model=createPresentationModel({snapshot:async()=>value,command:async(action,input)=>{calls.push([action,input]);if(action==="changes.list")return await new Promise(resolve=>{finish=resolve;});return {...list(),relativePath:input.relativePath,text:"@@ -1 +1 @@\n-old\n+new\n"};}});
  await model.refresh();model.select("fixture-rel-52");
  const pending=model.loadChanges();
  const cursor={...value.cursor,sequence:6};value={...value,cursor};
  model.events({kind:"events",cursor,events:[{type:"tool.completed",action:"terminal.read"}]});
  finish(list());await pending;
  assert.equal(model.state.changes.files.length,1);assert.equal(calls.length,1);
  await model.loadDiff("src/app.ts");assert.equal(model.state.diff.relativePath,"src/app.ts");
  value={...value,cursor:{...value.cursor,sequence:7}};await model.refresh();
  assert.equal(model.state.changes.stale,false);assert.equal(model.state.diff.relativePath,"src/app.ts");assert.equal(calls.length,2);
  model.invalidateChanges();assert.equal(model.state.changes.stale,true);assert.equal(model.state.diff,null);
});
test("changes selection fences late data and denial clears all cached content",async()=>{
  let value=raw(),finish,denied=false;
  const model=createPresentationModel({snapshot:async()=>value,command:async()=>{if(denied)throw Error("full_presentation_permission_denied");return await new Promise(resolve=>{finish=resolve;});}});
  await model.refresh();model.select("fixture-rel-52");
  const pending=model.loadChanges();model.select("fixture-rel-53");finish(list());await pending;
  assert.equal(model.state.changes,null);
  model.select("fixture-rel-52");denied=true;await model.loadChanges();
  assert.equal(model.state.connection,"denied");assert.equal(model.state.snapshot,null);assert.equal(model.state.selectedId,null);assert.equal(model.state.changes,null);assert.equal(model.state.diff,null);
});
test("changes normalize unknown counts without fabricating zero and enforce bounds",async()=>{
  const value=raw(),model=createPresentationModel({snapshot:async()=>value,command:async()=>({...list(),files:Array.from({length:105},(_,i)=>({path:"src/"+i,status:"modified",additions:i?null:-1,deletions:null}))})});
  await model.refresh();model.select("fixture-rel-52");await model.loadChanges();
  assert.equal(model.state.changes.files.length,100);assert.equal(model.state.changes.truncated,true);
  assert.equal(model.state.changes.files[0].additions,null);assert.equal(model.state.changes.files[0].deletions,null);
});
test("unavailable host Changes surface remains honest and sends no unsupported command",async()=>{
  const value=raw();value.commands={};let calls=0;
  const model=createPresentationModel({snapshot:async()=>value,command:async()=>{calls++;}});
  await model.refresh();model.select("fixture-rel-52");await model.loadChanges();
  assert.equal(model.state.changes.state,"unavailable");assert.equal(calls,0);
});
test("unified diff line numbers follow hunks and never interpret markup",()=>{
  const rows=diffLines("diff --git a/x b/x\n@@ -10,2 +20,2 @@\n-old\n+<script>unsafe()</script>\n same\n@@ -99 +100 @@\n-more\n+new");
  assert.deepEqual(rows[2],{type:"remove",oldLine:10,newLine:"",sign:"-",text:"old"});
  assert.deepEqual(rows[3],{type:"add",oldLine:"",newLine:20,sign:"+",text:"<script>unsafe()</script>"});
  assert.equal(diffLines("\n".repeat(3000)).length,601);
  assert.equal(rows[4].oldLine,11);assert.equal(rows[4].newLine,21);assert.equal(rows[6].oldLine,99);assert.equal(rows[7].newLine,100);
});

test("duplicate and long Thai titles retain identity plus available project and time context",()=>{
  const value=raw(),title="ตรวจสอบข้อมูลเดิมและผลการแจ้งเตือน ".repeat(4);
  value.sessions=[
    {taskSessionId:"session-one",title,project:"buddy-android",createdAt:"2026-11-30T01:00:00Z",status:"active"},
    {taskSessionId:"session-two",title,project:"chat-relay",createdAt:"2026-11-30T02:00:00Z",status:"active"},
    {taskSessionId:"session-empty",title:"",project:"chat-relay",createdAt:"2026-11-30T03:00:00Z",status:"pending"}
  ];
  const sessions=normalizeSnapshot(value).sessions;
  assert.equal(sessions[0].title,title);assert.equal(sessions[1].title,title);
  assert.notEqual(sessions[0].taskSessionId,sessions[1].taskSessionId);assert.notEqual(sessions[0].project,sessions[1].project);
  assert.notEqual(sessions[0].createdAt,sessions[1].createdAt);
  assert.equal(sessions[2].title,"Untitled session");assert.equal(sessions[2].createdAt,value.sessions[2].createdAt);
  assert.equal(sessions[2].project,"chat-relay");
});
test("individual call and job outcomes never rewrite session lifecycle or verification",()=>{
  const value=raw();
  value.sessions=[{taskSessionId:"session-one",title:"Review",status:"active",job:{jobId:"job-one",state:"exited",exitCode:0},
    activity:[{requestId:"call-one",action:"test.run",type:"tool.completed",ok:false}],evidence:[]}];
  const session=normalizeSnapshot(value).sessions[0];
  assert.equal(session.status,"active");assert.equal(sessionLabel(session.status),"In progress");
  assert.equal(jobLabel(session.job),"Completed");assert.equal(activityView(session.activity[0]).title,"Tests failed");
  assert.deepEqual(session.evidence,[],"a successful process does not manufacture verification evidence");
});

test("disconnect marks captured Changes stale and fences a late diff before reconnect",async()=>{
  let value=raw(),finish;
  const model=createPresentationModel({snapshot:async()=>value,command:async(action,input)=>action==="changes.list"?list():await new Promise(resolve=>{finish=resolve;})});
  await model.refresh();model.select("fixture-rel-52");await model.loadChanges();
  const pending=model.loadDiff("src/app.ts");model.disconnected();
  assert.equal(model.state.changes.stale,true);
  finish({...list(),relativePath:"src/app.ts",text:"late private diff"});await pending;
  assert.equal(model.state.diff,null);
  await model.refresh();assert.equal(model.state.connection,"connected");assert.equal(model.state.changes.stale,true);
  await model.loadChanges();assert.equal(model.state.changes.stale,false);
});
