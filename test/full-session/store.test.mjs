import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {DatabaseSync} from "node:sqlite";
import {openSessionStore,STORE_SCHEMA_VERSION} from "../../packages/full-runtime/src/session/store.mjs";
import {STORE_APPLICATION_ID,MIGRATIONS} from "../../packages/full-runtime/src/session/schema.mjs";

const A={accountId:"account-a",agentId:"agent-1",scopes:["read","write","terminal"]};
const B={accountId:"account-b",agentId:"agent-1",scopes:["read","write","terminal"]};
const C={accountId:"account-a",agentId:"agent-2",scopes:["read","write","terminal"]};
const R={...A,scopes:["read"]};
const rejects=(fn,code)=>assert.throws(fn,{code});
function folder(t){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"relay-full-session-"));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  return directory;
}
function setup(t,options={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"relay-full-session-"));
  const store=openSessionStore({directory,ownerEpoch:"owner-1",...options});
  t.after(()=>{try{store.close();}finally{fs.rmSync(directory,{recursive:true,force:true});}});
  return {directory,store};
}
const create=(store,opts={})=>store.ensure({principal:A,idempotencyKey:"request-1",intent:"create",title:"Test task",...opts}).session;
function snapshot(store,s,opts={}){return store.snapshot({principal:A,taskSessionId:s.taskSessionId,consumerId:"consumer-1",...opts});}
const at="2026-11-29T16:00:00.000Z";
const event=(s,sequence,extra={})=>({type:"tool.completed",taskSessionId:s.taskSessionId,requestId:"request-"+sequence,producerEpoch:"producer-1",sequence,at,action:"fs.read",ok:true,...extra});

test("atomic creation, idempotency and trusted binding; title hints never pick a session",async t=>{
  const {store}=setup(t);
  const args={principal:A,idempotencyKey:"ensure-1",title:"Task",verifiedBinding:{kind:"chat",id:"verified-chat",verified:true}};
  const results=await Promise.all(Array.from({length:10},()=>Promise.resolve().then(()=>store.ensure(args))));
  assert.equal(new Set(results.map(x=>x.session.taskSessionId)).size,1);
  assert.equal(results.filter(x=>x.disposition==="created").length,1);
  const s=results[0].session;
  assert.equal(store.ensure({...args,idempotencyKey:"ensure-2"}).session.taskSessionId,s.taskSessionId);
  rejects(()=>store.ensure({...args,title:"Other"}),"full_idempotency_conflict");
  rejects(()=>store.ensure({...args,idempotencyKey:"bad",verifiedBinding:{kind:"chat",id:"unverified"}}),"full_unverified_binding");
  const other=create(store,{title:"Task",idempotencyKey:"explicit-create"});
  const hints=store.ensure({principal:A,idempotencyKey:"hint",title:"Task"});
  assert.equal(hints.disposition,"choose-session");
  assert.deepEqual(new Set(hints.candidates.map(x=>x.taskSessionId)),new Set([s.taskSessionId,other.taskSessionId]));
  assert.equal(store.ensure({principal:A,idempotencyKey:"exact",intent:"resume",taskSessionId:s.taskSessionId}).session.taskSessionId,s.taskSessionId);
  rejects(()=>store.ensure({principal:A,idempotencyKey:"mismatch",taskSessionId:other.taskSessionId,verifiedBinding:args.verifiedBinding}),"full_binding_conflict");
});
test("scope checks include account and agent, not merely session or job id",t=>{
  const {store}=setup(t),s=create(store),taskSessionId=s.taskSessionId;
  store.registerJob({principal:A,taskSessionId,jobId:"job-1",attemptId:"attempt-1",ownerEpoch:"job-owner"});
  for(const p of [B,C]){
    rejects(()=>snapshot(store,s,{principal:p}),"full_unauthorized");
    rejects(()=>store.ensure({principal:p,taskSessionId,idempotencyKey:"cross",intent:"resume"}),"full_unauthorized");
    rejects(()=>store.getJob({principal:p,taskSessionId,jobId:"job-1"}),"full_unauthorized");
    rejects(()=>store.cancellationTarget({principal:p,taskSessionId,jobId:"job-1"}),"full_unauthorized");
  }
  rejects(()=>store.cancellationTarget({principal:R,taskSessionId,jobId:"job-1"}),"full_unauthorized");
  assert.equal(store.getJob({principal:R,taskSessionId,jobId:"job-1"}).state,"accepted");
});
test("checkpoint CAS, metadata allowlist and redaction; no raw output",t=>{
  const {store}=setup(t),s=create(store),taskSessionId=s.taskSessionId;
  const update={principal:A,taskSessionId,expectedRevision:1,facts:{summary:"Authorization: Bearer fixture-secret",requirements:["A"],changedFiles:["src/a.mjs"],outcomes:["review pending"]}};
  const result=store.checkpoint(update);assert.equal(result.revision,2);assert.equal(result.acknowledged,true);
  assert.doesNotMatch(JSON.stringify(result),/fixture-secret/);
  rejects(()=>store.checkpoint(update),"full_revision_conflict");
  rejects(()=>store.checkpoint({...update,expectedRevision:2,facts:{rawOutput:"secret"}}),"full_invalid_checkpoint_field");
  rejects(()=>store.checkpoint({...update,expectedRevision:2,facts:{changedFiles:[".env"]}}),"full_sensitive_metadata");
  rejects(()=>store.checkpoint({...update,expectedRevision:2,facts:{changedFiles:["../a"]}}),"full_invalid_relative_path");
  assert.equal(snapshot(store,s).session.revision,2);
});
test("bounded optional history, dedupe and independent consumer cursors",t=>{
  const {store}=setup(t,{historyLimit:3}),s=create(store),taskSessionId=s.taskSessionId;
  const first=snapshot(store,s);assert.equal(first.gap,true);assert.equal(first.retainedByModel,false);
  const one=store.appendHistory({principal:A,taskSessionId,events:[event(s,1,{rawOutput:"DO NOT STORE",command:"secret"}),event(s,2)]});
  const retry=store.appendHistory({principal:A,taskSessionId,events:[event(s,2)]});assert.equal(retry.sequence,one.sequence);
  const delta=snapshot(store,s,{cursor:first.cursor});assert.equal(delta.gap,false);assert.equal(delta.history.length,2);
  assert.doesNotMatch(JSON.stringify(delta),/DO NOT STORE|command|secret/);
  const consumer2=snapshot(store,s,{consumerId:"consumer-2",cursor:delta.cursor});assert.equal(consumer2.gap,true);assert.equal(consumer2.history.length,2);
  store.acknowledgeConsumer({principal:R,taskSessionId,consumerId:"consumer-1",cursor:delta.cursor,revision:delta.session.revision});
  rejects(()=>store.acknowledgeConsumer({principal:A,taskSessionId,consumerId:"consumer-2",cursor:delta.cursor,revision:1}),"full_invalid_cursor");
  store.appendHistory({principal:A,taskSessionId,events:[event(s,3),event(s,4),event(s,5),event(s,6)]});
  const pruned=snapshot(store,s,{cursor:delta.cursor});assert.equal(pruned.gap,true);assert.deepEqual(pruned.history.map(x=>x.sequence),[4,5,6]);
  const other=create(store,{idempotencyKey:"other",title:"Different"});
  assert.equal(snapshot(store,other,{cursor:first.cursor}).gap,true);
  store.appendHistory({principal:A,taskSessionId,events:[event(s,7)],gap:true});
  assert.deepEqual(snapshot(store,s,{cursor:pruned.cursor}).history.map(x=>x.sequence),[7]);
});
test("workspace intent, job lifecycle and reservations preserve terminal safeguards",t=>{
  const {store}=setup(t),s=create(store),taskSessionId=s.taskSessionId;
  const pending={workspaceId:"ws-1",taskSessionId,mode:"isolated",workspaceKind:"git",state:"pending"};
  store.setWorkspace({principal:A,taskSessionId,binding:pending,expectedRevision:1});
  store.setWorkspace({principal:A,taskSessionId,binding:{...pending,state:"ready",rootRef:"workspace-ref",branch:"feat/example"},expectedRevision:2});
  rejects(()=>store.setWorkspace({principal:A,taskSessionId,binding:{...pending,state:"ready",rootRef:"other"},expectedRevision:3}),"full_workspace_conflict");
  store.registerJob({principal:A,taskSessionId,jobId:"job-1",attemptId:"attempt-1",ownerEpoch:"producer-1"});
  const claim={resourceId:"resource-1",taskSessionId,ownerEpoch:"producer-1",attemptId:"attempt-1",mode:"write",state:"reserved"};
  store.setClaim({principal:A,taskSessionId,claim});
  const close={principal:A,taskSessionId,expectedRevision:3,facts:{summary:"Ready"},status:"completed"};
  rejects(()=>store.checkpoint(close),"full_jobs_unresolved");
  const ev={jobId:"job-1",attemptId:"attempt-1",ownerEpoch:"producer-1",sequence:1,state:"running"};
  assert.equal(store.recordJobEvent({principal:A,taskSessionId,jobId:"job-1",event:ev}).applied,true);
  assert.equal(store.recordJobEvent({principal:A,taskSessionId,jobId:"job-1",event:ev}).applied,false);
  store.recordJobEvent({principal:A,taskSessionId,jobId:"job-1",event:{...ev,sequence:2,state:"exited",exitCode:0}});
  rejects(()=>store.checkpoint(close),"full_resources_unresolved");
  store.setClaim({principal:A,taskSessionId,claim:{...claim,state:"released"}});
  assert.equal(store.checkpoint(close).session.status,"completed");
  rejects(()=>store.ensure({principal:A,taskSessionId,idempotencyKey:"terminal-default"}),"full_explicit_resume_or_new_attempt");
  assert.equal(store.ensure({principal:A,taskSessionId,idempotencyKey:"terminal-resume",intent:"resume"}).session.status,"completed");
  const next=store.ensure({principal:A,taskSessionId,idempotencyKey:"terminal-new",intent:"new-attempt",title:"Retry"});
  assert.equal(next.disposition,"new-attempt");assert.notEqual(next.session.taskSessionId,taskSessionId);
  rejects(()=>store.deleteSession({principal:A,taskSessionId}),"full_delete_confirmation_required");
  assert.equal(store.deleteSession({principal:A,taskSessionId,confirmed:true}).acknowledged,true);
  rejects(()=>snapshot(store,s),"full_unauthorized");
});
test("one durable owner, fencing and clean reopen reconcile uncertain jobs and claims",t=>{
  const directory=folder(t);
  const first=openSessionStore({directory,ownerEpoch:"owner-1"});
  const s=create(first),taskSessionId=s.taskSessionId;
  first.registerJob({principal:A,taskSessionId,jobId:"job-1",attemptId:"attempt-1",ownerEpoch:"job-owner"});
  first.setClaim({principal:A,taskSessionId,claim:{resourceId:"r1",taskSessionId,ownerEpoch:"job-owner",attemptId:"attempt-1",mode:"write",state:"reserved"}});
  rejects(()=>openSessionStore({directory,ownerEpoch:"owner-2"}),"full_store_owned");
  rejects(()=>openSessionStore({directory,ownerEpoch:"owner-2",recoverPrevious:{ownerEpoch:"owner-1",confirmedStopped:false}}),"full_store_owned");
  rejects(()=>openSessionStore({directory,ownerEpoch:"owner-2",recoverPrevious:{ownerEpoch:"owner-1",confirmedStopped:true}}),"full_store_owned");
  first.close();
  const second=openSessionStore({directory,ownerEpoch:"owner-2"});
  try{
    const result=snapshot(second,s);
    assert.equal(result.jobs[0].state,"outcome-unknown");assert.equal(result.claims[0].state,"quarantined");
    rejects(()=>second.setClaim({principal:A,taskSessionId,claim:{...result.claims[0],state:"reserved"}}),"full_claim_requires_reconciliation");
    rejects(()=>second.checkpoint({principal:A,taskSessionId,expectedRevision:1,facts:{},status:"completed"}),"full_jobs_unresolved");
  }finally{second.close();}
});
test("actual abrupt owner process exit retains acknowledged facts and marks accepted job unknown",async t=>{
  const directory=folder(t);
  const storeUrl=new URL("../../packages/full-runtime/src/session/store.mjs",import.meta.url).href;
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {openSessionStore} from ${JSON.stringify(storeUrl)};
    const principal=${JSON.stringify(A)};
    const store=openSessionStore({directory:${JSON.stringify(directory)},ownerEpoch:"crashed-owner"});
    const session=store.ensure({principal,idempotencyKey:"create",intent:"create",title:"Crash fixture"}).session;
    store.checkpoint({principal,taskSessionId:session.taskSessionId,expectedRevision:1,facts:{summary:"durable checkpoint"}});
    store.registerJob({principal,taskSessionId:session.taskSessionId,jobId:"unknown-job",attemptId:"attempt",ownerEpoch:"crashed-producer"});
    process.stdout.write(JSON.stringify(session)+"\\n");
    setInterval(()=>{},1000);
  `],{stdio:["ignore","pipe","pipe"],windowsHide:true});
  let stderr="",stdout="";
  child.stderr.on("data",x=>stderr+=x);
  try {
    const session=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("child ACK timeout "+stderr)),10000);
      child.once("exit",code=>{clearTimeout(timer);reject(new Error("child exited "+code+" "+stderr));});
      child.stdout.on("data",chunk=>{stdout+=chunk;if(stdout.includes("\n")){clearTimeout(timer);resolve(JSON.parse(stdout.trim()));}});
    });
    const exited=once(child,"exit");child.kill();await exited;
    // The OS-released owner guard proves the exact protected predecessor has
    // stopped; no caller-provided PID/expiry/manual recovery assertion.
    const store=openSessionStore({directory,ownerEpoch:"next-owner"});
    try {
      const view=snapshot(store,session);
      assert.equal(view.session.facts.summary,"durable checkpoint");
      assert.equal(view.session.revision,2);assert.equal(view.jobs[0].state,"outcome-unknown");
      assert.equal(view.gap,true);assert.equal(view.provenance.ownerEpoch,"next-owner");
      assert.equal(view.jobs.length,1);
    }finally{store.close();}
  } finally { if(child.exitCode===null&&child.signalCode===null){const exited=once(child,"exit");child.kill();await exited;} }
});
test("staged v1 migration preserves facts, incompatible and corrupt database not reset",t=>{
  const directory=folder(t);
  const filename=path.join(directory,"sessions.sqlite");
  const db=new DatabaseSync(filename);
  db.exec(MIGRATIONS[0]);db.exec("PRAGMA application_id="+STORE_APPLICATION_ID+"; PRAGMA user_version=1");
  db.prepare("INSERT INTO sessions(id,account_id,agent_id,title,status,facts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("old-session",A.accountId,A.agentId,"Old","active",JSON.stringify({summary:"old evidence"}),at,at);
  db.close();
  const store=openSessionStore({directory,ownerEpoch:"migrated"});
  assert.equal(store.schemaVersion,STORE_SCHEMA_VERSION);
  assert.equal(store.snapshot({principal:A,taskSessionId:"old-session",consumerId:"new-consumer"}).session.facts.summary,"old evidence");
  store.close();
  const newer=new DatabaseSync(filename);newer.exec("PRAGMA user_version=99");newer.close();
  rejects(()=>openSessionStore({directory,ownerEpoch:"older"}),"full_schema_incompatible");
  const inspect=new DatabaseSync(filename);assert.equal(inspect.prepare("PRAGMA user_version").get().user_version,99);assert.equal(inspect.prepare("SELECT count(*) n FROM sessions").get().n,1);inspect.close();
  const bad=folder(t),badFile=path.join(bad,"sessions.sqlite");const bytes=Buffer.from("not a database");
  fs.writeFileSync(badFile,bytes);assert.throws(()=>openSessionStore({directory:bad,ownerEpoch:"owner"}));
  assert.deepEqual(fs.readFileSync(badFile),bytes);
});
test("SQLite page quota failure does not acknowledge or mutate prior checkpoint",t=>{
  const directory=folder(t);
  let store=openSessionStore({directory,ownerEpoch:"initial"});
  const s=create(store);store.close();
  const db=new DatabaseSync(path.join(directory,"sessions.sqlite"));
  const pages=db.prepare("PRAGMA page_count").get().page_count;db.close();
  store=openSessionStore({directory,ownerEpoch:"quota",maxDatabasePages:pages});
  try{
    rejects(()=>store.checkpoint({principal:A,taskSessionId:s.taskSessionId,expectedRevision:1,facts:{requirements:Array.from({length:32},(_,i)=>String(i).padEnd(500,"x")),summary:"large checkpoint"}}),"full_storage_full");
    const view=snapshot(store,s);assert.equal(view.session.revision,1);assert.equal(view.session.facts.summary,"");
  }finally{store.close();}
});
test("durable resource conflicts fail closed without becoming a second scheduler",t=>{
  const {store}=setup(t),s=create(store),other=create(store,{idempotencyKey:"other"});
  const first={resourceId:"canonical-resource",taskSessionId:s.taskSessionId,ownerEpoch:"producer",attemptId:"attempt-1",mode:"write",state:"reserved"};
  store.setClaim({principal:A,taskSessionId:s.taskSessionId,claim:first});
  const second={...first,taskSessionId:other.taskSessionId,attemptId:"attempt-2"};
  rejects(()=>store.setClaim({principal:A,taskSessionId:other.taskSessionId,claim:second}),"full_claim_conflict");
  store.setClaim({principal:A,taskSessionId:s.taskSessionId,claim:{...first,state:"released"}});
  rejects(()=>store.setClaim({principal:A,taskSessionId:s.taskSessionId,claim:first}),"full_claim_attempt_reused");
  assert.equal(store.setClaim({principal:A,taskSessionId:other.taskSessionId,claim:second}).acknowledged,true);
});
test("bounded snapshot prioritizes unresolved jobs and offers scoped pages",t=>{
  const {store}=setup(t),s=create(store),taskSessionId=s.taskSessionId;
  for(let i=0;i<40;i++)store.registerJob({principal:A,taskSessionId,jobId:"job-"+String(i).padStart(2,"0"),attemptId:"attempt",ownerEpoch:"producer"});
  const view=snapshot(store,s);
  assert.equal(view.jobSummary.total,40);assert.equal(view.jobSummary.omitted,16);assert.equal(view.jobSummary.unresolved,40);
  assert.ok(Buffer.byteLength(JSON.stringify(view))<65536);
  const page=store.listJobs({principal:A,taskSessionId});assert.equal(page.items.length,32);assert.equal(store.listJobs({principal:A,taskSessionId,after:page.next}).items.length,8);
  rejects(()=>store.listJobs({principal:B,taskSessionId}),"full_unauthorized");
});

test("legacy unguarded stale ownership never becomes automatic crash proof",t=>{
  const directory=folder(t),filename=path.join(directory,"sessions.sqlite");
  const legacy=new DatabaseSync(filename);
  legacy.exec(MIGRATIONS[0]);legacy.exec("PRAGMA application_id="+STORE_APPLICATION_ID+"; PRAGMA user_version=1");
  legacy.prepare("UPDATE store_owner SET epoch=? WHERE id=1").run("legacy-owner");legacy.close();
  rejects(()=>openSessionStore({directory,ownerEpoch:"new-owner"}),"full_store_owned");
  const inspect=new DatabaseSync(filename);
  assert.equal(inspect.prepare("SELECT epoch FROM store_owner WHERE id=1").get().epoch,"legacy-owner");inspect.close();
  // Only an explicit trusted supervisor assertion can handle this old format.
  const recovered=openSessionStore({directory,ownerEpoch:"new-owner",recoverPrevious:{ownerEpoch:"legacy-owner",confirmedStopped:true}});
  recovered.close();
});
