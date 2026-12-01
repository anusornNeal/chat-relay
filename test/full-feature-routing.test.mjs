import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {recommendCodingRoute,codingPrepareInput} from "../src/full-feature-routing.mjs";
import {parseRemoteFullRequest,createAuthorizedFullInvocation,parseAuthorizedFullInvocation,REMOTE_SESSION_OPERATIONS} from "../packages/full-contracts/remote-session.mjs";
import {LocalUsageHistory} from "../agent/local-usage.mjs";

const project={projectKey:"buddy-android",agentId:"fixture",cwd:"C:/Projects/buddy-android"};
const route=(query,phase="implement",extra={})=>recommendCodingRoute({...project,query,phase,...extra});

test("adaptive guidance favors substantial coding without routing tiny, read-only or unrelated tasks",()=>{
  for(const q of ["Implement Jira feature across modules","Find root cause of a lifecycle regression","แก้บั๊กหลายไฟล์","Refactor shared architecture"]){
    assert.equal(route(q)?.strategy,"full-preferred",q);
  }
  for(const q of ["Fix a typo","Small fix for a feature","เปลี่ยนสี","แก้บรรทัดเดียว","Read one file","Run git status"]){
    assert.equal(route(q),undefined,q);
  }
  assert.equal(route("Read Jira ticket for feature","read"),undefined);
  assert.equal(route("Implement feature","implement",{codingComplexity:"simple"}),undefined);
  assert.equal(route("QCA-4453","implement",{codingComplexity:"complex"}).operation,"full.coding.prepare");
  assert.equal(recommendCodingRoute({query:"Recommend an architecture for a house",phase:"general"}),undefined);
  assert.equal(recommendCodingRoute({query:"Plan a feature film",phase:"plan"}),undefined);
  assert.equal(route("  ","implement",{codingComplexity:"complex"}),undefined);
  const choice=route("Implement feature","plan");
  assert.equal(choice.repoPathHint,project.cwd);
  assert.equal(choice.taskContext.phase,"prepare");
  assert.equal(choice.capability,"full.coding.prepare");
  assert.equal(choice.taskContext.consumerId,"coding-task");
  assert.match(choice.guidance,/not per phase/);
  assert.equal(route("Refactor "+"x".repeat(1100)).taskContext.query.length,512);
});

test("one-shot preparation shares exact automatic chat identity and preserves explicit session selection",()=>{
  const source={repoPath:"C:/Projects/buddy-android",taskContext:{consumerId:"coding-task",query:"Implement feature"}};
  const trusted={reliableIdentity:true,activityId:"act_"+"a".repeat(20)};
  const first=codingPrepareInput(source,trusted),second=codingPrepareInput(source,trusted);
  assert.deepEqual(first,second);
  assert.equal(first.idempotencyKey,"auto-chat-"+trusted.activityId);
  assert.equal(first.title,"Chat aaaaaaaa");
  assert.equal(Object.hasOwn(source,"title"),false);
  assert.equal(codingPrepareInput(source,{...trusted,reliableIdentity:false}),source);
  assert.equal(codingPrepareInput(source,{...trusted,activityId:"untrusted"}),source);
  for(const explicit of [{...source,taskSessionId:"chosen"},{...source,idempotencyKey:"chosen"},{...source,title:"Named task"}]){
    assert.equal(codingPrepareInput(explicit,trusted),explicit);
  }
  const parsed=parseRemoteFullRequest({operation:"full.coding.prepare",input:first});
  assert.deepEqual(parsed.requiredScopes,["read","write"]);
  assert.ok(!REMOTE_SESSION_OPERATIONS.includes("full.coding.prepare"),"Core-only operation cannot become a required host operation");
  const invocation=createAuthorizedFullInvocation({operation:"full.coding.prepare",input:first},{accountId:"owner",agentId:"fixture"});
  assert.throws(()=>parseAuthorizedFullInvocation({...invocation,principal:{...invocation.principal,scopes:["read"]}},"fixture"),/full_unauthorized/);
  for(const input of [source,{...source,taskSessionId:"a",idempotencyKey:"b"},{...first,mode:"isolated"},{...first,repoPath:""},{...first,taskContext:null},{...first,taskContext:{...source.taskContext,budgetBytes:999999}},{taskSessionId:"chosen",title:"overwrite",taskContext:source.taskContext}]){
    assert.throws(()=>parseRemoteFullRequest({operation:"full.coding.prepare",input}));
  }
  assert.deepEqual(parseRemoteFullRequest({operation:"full.coding.prepare",input:{taskSessionId:"chosen",taskContext:source.taskContext}}).requiredScopes,["read","write"]);
});

test("Full operation usage counts actual wire requests and survives restart without storing private inputs",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-adoption-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"usage.json"),now=()=>Date.parse("2026-12-01T11:00:00Z");
  const usage=new LocalUsageHistory({file,now,autoFlush:false});
  const invoke=(operation,ok)=>usage.record({action:"full.invoke",ok,durationMs:2,summary:"PRIVATE_SUMMARY"},{action:"full.invoke",operation,input:{query:"PRIVATE_QUERY"}},{ok});
  invoke("full.coding.prepare",true);
  invoke("full.workspace.read",true);
  invoke("full.verification.assess",false);
  invoke("full.PRIVATE_UNKNOWN",false);
  usage.record({action:"fs.read",ok:true}, {}, {});
  const rows=usage.stats(1).byTool;
  assert.equal(rows.find(r=>r.action==="full.coding.prepare").calls,1);
  assert.equal(rows.find(r=>r.action==="full.verification.assess").failed,1);
  assert.equal(rows.find(r=>r.action==="other").calls,1);
  assert.equal(usage.diagnosticSnapshot().rows[0].action,"full.coding.prepare");
  usage.close();
  assert.ok(!(await fs.readFile(file,"utf8")).includes("PRIVATE"));
  const restored=new LocalUsageHistory({file,now,autoFlush:false});
  assert.deepEqual(restored.stats(1).byTool,rows);
  restored.close();
});
