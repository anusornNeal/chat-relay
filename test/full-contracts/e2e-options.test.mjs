import test from "node:test";
import assert from "node:assert/strict";
import {FULL_PACKAGE,FULL_API_VERSION,negotiateManifest} from "../../packages/full-contracts/index.mjs";
import {parseRemoteFullRequest,createAuthorizedFullInvocation,parseAuthorizedFullInvocation,REMOTE_FULL_CAPABILITIES} from "../../packages/full-contracts/remote-session.mjs";

const parse=(operation,input)=>parseRemoteFullRequest({operation,input:{taskSessionId:"task",...input}});
const start={idempotencyKey:"same-attempt",command:"node --test"};
test("bounded wait remains data-only with unchanged start/read authority",()=>{
  for(const waitMs of [0,1,8000]){
    for(const operation of ["full.job.start","full.job.read"]){
      const input=operation.endsWith("start")?start:{jobId:"job"};
      const parsed=parse(operation,{...input,waitMs});
      assert.equal(parsed.input.waitMs,waitMs);
      assert.deepEqual(parsed.requiredScopes,operation.endsWith("start")?["read","write","terminal"]:["read","terminal"]);
      const invocation=createAuthorizedFullInvocation(parsedRequest(parsed),{accountId:"owner",agentId:"agent"});
      assert.deepEqual(parseAuthorizedFullInvocation(invocation,"agent").input,parsed.input);
      assert.throws(()=>parseAuthorizedFullInvocation({...invocation,principal:{...invocation.principal,scopes:["read"]}},"agent"));
    }
  }
  for(const waitMs of [-1,8001,1.5,"100",null,NaN,Infinity])
    for(const operation of ["full.job.start","full.job.read"])
      assert.throws(()=>parse(operation,{...(operation.endsWith("start")?start:{jobId:"job"}),waitMs}),{code:"full_invalid_wait"});
  assert.equal(Object.hasOwn(parse("full.job.start",start).input,"waitMs"),false);
  assert.throws(()=>parse("full.job.status",{jobId:"job",waitMs:1}),{code:"full_invalid_remote_input"});
});
function parsedRequest({operation,input}){return {operation,input};}

test("fused retrieval bounds independent items and rejects authority or effects",()=>{
  const input={queries:[{kind:"symbols",query:"value0",limit:4},{kind:"dependencies",files:["src.ts"],direction:"consumers",depth:2},{kind:"search",query:"needle"}],readPaths:["src.ts","test.ts"]};
  const parsed=parse("full.intelligence.refresh",input);
  assert.deepEqual(parsed.input,{taskSessionId:"task",...input});
  assert.deepEqual(parsed.requiredScopes,["read","write"]);
  assert.deepEqual(parse("full.intelligence.refresh",{}).input,{taskSessionId:"task"});
  for(const queries of [[],Array(5).fill({kind:"search",query:"x"}),[{kind:"refresh"}],[{kind:"job.start",command:"echo bad"}],[{kind:"search",query:"x",taskSessionId:"other"}],[{kind:"symbols",query:"x",principal:{accountId:"other"}}],[{kind:"search",query:"x",cursor:"other"}],[{kind:"symbols",query:"x",limit:11}],[{kind:"dependencies",files:["../escape"]}],[{kind:"dependencies",files:["src.ts"],depth:5}],[{kind:"search",query:" "}]])
    assert.throws(()=>parse("full.intelligence.refresh",{queries}));
  for(const readPaths of [[],Array(5).fill("src.ts"),["a.ts","A.ts"],["../escape"],["C:/escape"],[".git/config"],[".workspace/other"],["NUL.txt"],["trailing."]])
    assert.throws(()=>parse("full.intelligence.refresh",{readPaths}));
});

test("E2E optimizations negotiate as optional capabilities without retiring older providers",()=>{
  const older=["full.host","full.sessions","full.intelligence","full.jobs"];
  const manifest={packageName:FULL_PACKAGE,apiVersion:FULL_API_VERSION,version:"1.0.0",coreVersions:["1.0.0"],platform:"win32",arch:"x64",sha256:"a".repeat(64),sizeBytes:1024,capabilities:older};
  const target={coreVersion:"1.0.0",platform:"win32",arch:"x64",supportedCapabilities:REMOTE_FULL_CAPABILITIES};
  assert.deepEqual(negotiateManifest(manifest,target).capabilities,older);
  const next={...manifest,capabilities:[...older,"full.intelligence.batch","full.jobs.wait"]};
  assert.deepEqual(negotiateManifest(next,target).capabilities,next.capabilities);
  assert.deepEqual(negotiateManifest(next,{...target,supportedCapabilities:older}).capabilities,older);
});

test("task-focused refresh validates a bounded data-only request and preserves authority",()=>{
 const taskContext={consumerId:"instant",query:"QCA-4321 Reuse TodoRouter",phase:"implement",requirements:["Preserve route"],budgetBytes:10000};
 const request=parse("full.intelligence.refresh",{taskContext});
 assert.deepEqual(request.input.taskContext,taskContext);
 assert.deepEqual(request.requiredScopes,["read","write"]);
 for(const invalid of [null,{}, {...taskContext,consumerId:"../escape"},{...taskContext,query:" "},{...taskContext,query:"x".repeat(513)},{...taskContext,phase:"unknown"},{...taskContext,budgetBytes:16001},{...taskContext,requirements:Array(33).fill("x")},{...taskContext,learn:[{memoryId:"m",content:"x",principal:{accountId:"foreign"}}]},{...taskContext,taskSessionId:"foreign"},{...taskContext,command:"whoami"},{...taskContext,cursor:{deliveryId:"other"}}])
   assert.throws(()=>parse("full.intelligence.refresh",{taskContext:invalid}),{code:"full_invalid_task_context"});
 assert.ok(REMOTE_FULL_CAPABILITIES.includes("full.intelligence.task-context"));
 assert.ok(REMOTE_FULL_CAPABILITIES.includes("full.intelligence.task-context.expand"));
 for(const detail of ["compact","expanded"])assert.equal(parse("full.intelligence.refresh",{taskContext:{...taskContext,detail}}).input.taskContext.detail,detail);
 for(const detail of ["unbounded",null,42,{}])assert.throws(()=>parse("full.intelligence.refresh",{taskContext:{...taskContext,detail}}),{code:"full_invalid_task_context"});
 const reads=parse("full.workspace.read",{relativePaths:["src.ts","test.ts"]});
 assert.deepEqual(reads.requiredScopes,["read"]);
 for(const input of [{relativePaths:[]},{relativePaths:["../escape"]},{relativePaths:["A.ts","a.ts"]},{relativePath:"src.ts",relativePaths:["src.ts"]},{relativePaths:Array(5).fill("src.ts")},{relativePaths:[".workspace/private"]}])assert.throws(()=>parse("full.workspace.read",input));
});
