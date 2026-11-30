import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {generateKeyPairSync,sign,randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {provisionOperatorFixture} from "../../test/operator-fixture.mjs";
import {fullStateDirectory,supportedFullNode} from "../../cli/full-launch.mjs";

// Only a freshly spawned local Worker, disposable credentials and test trust.
assert.ok(supportedFullNode());
const repo=fileURLToPath(new URL("../../",import.meta.url));
const candidate=path.resolve(process.argv[2]||"");
const raw=JSON.parse(await fs.readFile(path.join(candidate,"manifest.unsigned.json"),"utf8"));
assert.equal(raw.metadata.mode,"headless");assert.equal(raw.schema.writeVersion,3);
const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-remote-smoke-"));
const home=path.join(root,"home"),allowed=path.join(root,"allowed"),source=path.join(root,"source");
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let worker,runner,dbFile,runnerLogs="",workerLogs="";
const running=child=>child&&child.exitCode===null&&child.signalCode===null;
const stopTree=child=>{
  if(!running(child))return;
  if(process.platform==="win32"){
    try{execFileSync("taskkill.exe",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});}catch{}
  }else child.kill("SIGTERM");
};
const waitFor=async(label,fn,ms=30000)=>{
  const end=Date.now()+ms;
  let last;
  while(Date.now()<end){
    try{const value=await fn();if(value)return value;}catch(error){last=error;}
    await pause(250);
  }
  throw new Error(label+" timed out"+(last?": "+last.message:""));
};
async function allocatePort(){
  const server=net.createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
const childEnv={...process.env,WRANGLER_SEND_METRICS:"false",CI:"1",TEST_ADMIN_TOKEN:"test-admin"};
delete childEnv.CHAT_RELAY_FULL_BOOTSTRAP;
process.env.TEST_ADMIN_TOKEN="test-admin";
try{
  await Promise.all([home,allowed,source].map(dir=>fs.mkdir(dir)));
  await fs.writeFile(path.join(allowed,"fixture.txt"),"unchanged");
  await fs.writeFile(path.join(allowed,".gitignore"),".workspace/\nshared/\n");
  await fs.writeFile(path.join(allowed,"src.ts"),"export function relayValue(){ return 1; }\n");
  await fs.writeFile(path.join(allowed,"src.test.ts"),"import {relayValue} from './src';\nrelayValue();\n");
  await fs.writeFile(path.join(allowed,"src.verify.test.mjs"),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {relayValue} from './src.ts';\ntest('returns required value',()=>assert.equal(relayValue(),2));\n");
  const git=(...args)=>execFileSync("git",["-C",allowed,...args],{stdio:"ignore",windowsHide:true});
  git("init","-b","main");
  git("config","core.autocrlf","false");
  git("add","fixture.txt",".gitignore","src.ts","src.test.ts","src.verify.test.mjs");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","fixture");
  const shared=path.join(allowed,"shared");
  git("worktree","add","-b","shared",shared);
  await fs.writeFile(path.join(allowed,"oversized.txt"),"x".repeat(8193));
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const payload=Buffer.from(JSON.stringify(raw));
  await fs.writeFile(path.join(source,"manifest.json"),JSON.stringify({keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,privateKey).toString("base64")}));
  await fs.copyFile(path.join(candidate,"artifact.tar"),path.join(source,"artifact.tar"));
  await fs.writeFile(path.join(home,"full-release.json"),JSON.stringify({headlessVersion:raw.version,trustedKeys:{fixture:publicKey.export({type:"spki",format:"pem"})},sourceDirectory:source}));
  const port=await allocatePort(),base="http://127.0.0.1:"+port;
  worker=spawn(process.execPath,[path.join(repo,"node_modules/wrangler/bin/wrangler.js"),"dev","--local","--ip","127.0.0.1","--port",String(port),"--persist-to",path.join(root,"worker"),"--var","AGENT_TOKEN:test-agent","--var","CALLER_TOKEN:test-caller","--var","ADMIN_TOKEN:test-admin","--var","OPENAI_APPS_CHALLENGE:test-openai-apps-challenge"],{cwd:repo,env:childEnv,stdio:["ignore","pipe","pipe"],windowsHide:true});
  for(const stream of [worker.stdout,worker.stderr])stream.on("data",chunk=>{workerLogs=(workerLogs+chunk).slice(-6000);});
  await waitFor("local Worker",async()=>(await fetch(base+"/admin/state",{headers:{authorization:"Bearer test-admin"},signal:AbortSignal.timeout(2000)})).ok,45000);
  const suffix=randomUUID().slice(0,8),agentId="full-"+suffix;
  const creds=await provisionOperatorFixture(base,{userId:"owner-"+suffix,name:"Fixture owner",agentId,agentName:"Fixture agent"});
  const owner=creds.userToken;
  const config={relayUrl:base,user:creds.user,agentId,agentName:"Fixture agent",allowedRoots:allowed,terminalEnabled:true,desktopEnabled:false,credentialStorage:"file"};
  await fs.writeFile(path.join(home,"config.json"),JSON.stringify(config));
  await fs.writeFile(path.join(home,"secrets.json"),JSON.stringify({userToken:owner,agentToken:creds.agentToken}),{mode:0o600});
  dbFile=path.join(fullStateDirectory(home,config),"sessions.sqlite");
  runner=spawn(process.execPath,[path.join(repo,"bin/chat-relay.js"),"remote","--full","--headless","--plain"],{cwd:repo,env:{...childEnv,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"},stdio:["ignore","pipe","pipe","ipc"],windowsHide:true});
  for(const stream of [runner.stdout,runner.stderr])stream.on("data",chunk=>{runnerLogs=(runnerLogs+chunk).slice(-6000);});
  const post=async(route,token,body)=>{
    const res=await fetch(base+route,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    return {status:res.status,ok:res.ok,data:await res.json()};
  };
  const direct=(token,payload)=>post("/relay?agentId="+agentId,token,{payload});
  const rawCall=(token,action,input)=>direct(token,{action,input});
  const succeeded=r=>r.ok&&r.data.payload?.ok===true;
  const call=async(token,action,input)=>{
    const r=await rawCall(token,action,input);
    assert.ok(succeeded(r),action+": "+JSON.stringify(r));return r.data.payload.result;
  };
  const denied=async(token,action,input)=>assert.equal(succeeded(await rawCall(token,action,input)),false);
  const admin=async(route,body)=>{const r=await post(route,"test-admin",body);assert.ok(r.ok,JSON.stringify(r));return r.data;};
  const configReady=async()=>{
    const r=await direct(owner,{action:"agent.config"});
    if(!r.ok)return null;
    const caps=r.data.payload?.protocol?.capabilities??[];
    const missing=["full.sessions","full.workspace.readonly","full.workspace.isolated","full.workspace.edit","full.intelligence","full.verification","full.diagnostics",...(raw.capabilities.includes("full.jobs")?["full.jobs"]:[])].filter(cap=>!caps.includes(cap));
    if(missing.length)throw new Error("missing capabilities: "+missing.join(", "));
    return r.data.payload;
  };
  await waitFor("verified Full agent",configReady,45000);
  console.log("PASS signed candidate -> actual CLI -> supervised host -> local Worker");
  const input={intent:"create",idempotencyKey:"one",title:"Shared title"};
  const first=await call(owner,"full.session.ensure",input),id=first.session.taskSessionId;
  assert.equal((await call(owner,"full.session.ensure",input)).session.taskSessionId,id);
  assert.notEqual((await call(owner,"full.session.ensure",{...input,idempotencyKey:"two"})).session.taskSessionId,id);
  assert.equal((await call(owner,"full.session.ensure",{...input,intent:"ensure",idempotencyKey:"choose"})).disposition,"choose-session");
  assert.equal((await call(owner,"full.session.list",{})).items.length,2);
  const race=await Promise.all(["one","two"].map(summary=>rawCall(owner,"full.task.checkpoint",{taskSessionId:id,expectedRevision:1,facts:{summary}})));
  assert.equal(race.filter(succeeded).length,1);
  const snapshot=await call(owner,"full.session.snapshot",{taskSessionId:id,consumerId:"chat-one"});
  assert.equal(snapshot.session.revision,2);
  assert.equal((await call(owner,"full.session.acknowledge",{taskSessionId:id,consumerId:"chat-one",cursor:snapshot.cursor,revision:snapshot.session.revision})).retainedByModel,false);
  const cross=await call(owner,"full.session.snapshot",{taskSessionId:id,consumerId:"chat-two",cursor:snapshot.cursor});
  assert.equal(cross.gap,true);
  console.log("PASS explicit session identity, idempotency, concurrent CAS, consumer gap");
  const reader=await admin("/admin/users",{id:"reader-"+suffix,name:"Fixture reader"});
  await denied(reader.token,"full.session.list",{});
  await admin("/admin/grants",{userId:reader.user.id,agentId,scopes:["read"]});
  await waitFor("read grant",async()=>succeeded(await rawCall(reader.token,"full.session.list",{})));
  assert.equal((await call(reader.token,"full.session.list",{})).items.length,0);
  await denied(reader.token,"full.session.snapshot",{taskSessionId:id});
  await denied(reader.token,"full.session.ensure",{intent:"create",idempotencyKey:"reader"});
  await admin("/admin/grants",{userId:reader.user.id,agentId,scopes:["read","write"]});
  await waitFor("write grant",async()=>succeeded(await rawCall(reader.token,"full.session.ensure",{intent:"create",idempotencyKey:"reader"})));
  assert.equal((await call(reader.token,"full.session.list",{})).items.length,1);
  await denied(reader.token,"full.task.checkpoint",{taskSessionId:id,expectedRevision:2,facts:{summary:"forged"}});
  await denied(owner,"full.session.list",{principal:{accountId:reader.user.id}});
  await denied(owner,"full.task.checkpoint",{taskSessionId:id,expectedRevision:2,facts:{evidence:[]}});
  assert.equal((await direct(owner,{action:"full.invoke",operation:"full.session.list",input:{},principal:{accountId:reader.user.id,agentId,scopes:["read"]}})).status,409);
  const scoped=await direct(owner,{action:"fs.write",path:path.join(allowed,"fixture.txt"),content:"changed",taskSessionId:id});
  assert.equal(scoped.status,409);
  assert.equal(await fs.readFile(path.join(allowed,"fixture.txt"),"utf8"),"unchanged");
  const legacy=await direct(owner,{action:"fs.read",path:path.join(allowed,"fixture.txt")});
  assert.ok(legacy.ok&&legacy.data.payload?.content==="unchanged",JSON.stringify(legacy));
  console.log("PASS real Worker ACL, cross-account isolation, authority injection, legacy fallback blocked");
  const newSession=async(key)=>(await call(owner,"full.session.ensure",{intent:"create",idempotencyKey:key,title:key})).session.taskSessionId;
  const mainId=await newSession("main-workspace"),sharedId=await newSession("shared-workspace"),researchId=await newSession("research-workspace"),deniedId=await newSession("denied-workspace");
  const bind={taskSessionId:mainId,kind:"git",mode:"main",repoPath:allowed};
  const bound=await call(owner,"full.workspace.ensure",bind);
  assert.equal(bound.binding.state,"ready");assert.equal(bound.binding.mode,"main");assert.equal(bound.readOnly,false);
  assert.equal(bound.binding.rootRef,undefined);
  assert.equal((await call(owner,"full.workspace.ensure",bind)).binding.workspaceId,bound.binding.workspaceId);
  const sharedBound=await call(owner,"full.workspace.ensure",{taskSessionId:sharedId,kind:"git",mode:"shared",repoPath:allowed,sharedPath:shared});
  assert.equal(sharedBound.binding.branch,"shared");
  assert.equal((await call(owner,"full.workspace.ensure",{taskSessionId:researchId,kind:"research"})).binding.mode,"none");
  assert.equal((await call(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:"fixture.txt"})).content,"unchanged");
  assert.equal((await call(owner,"full.workspace.read",{taskSessionId:sharedId,relativePath:"fixture.txt"})).content,"unchanged");
  await denied(reader.token,"full.workspace.read",{taskSessionId:mainId,relativePath:"fixture.txt"});
  await denied(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:"../home/secrets.json"});
  await denied(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:".git/config"});
  await denied(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:"oversized.txt"});
  await denied(owner,"full.workspace.read",{taskSessionId:researchId,relativePath:"fixture.txt"});
  await denied(owner,"full.workspace.ensure",{...bind,taskSessionId:deniedId,repoPath:root});
  await denied(owner,"full.workspace.ensure",{...bind,taskSessionId:deniedId,mode:"invalid"});
  await denied(owner,"full.workspace.ensure",{...bind,mode:"shared",sharedPath:shared});
  assert.equal((await call(owner,"full.session.snapshot",{taskSessionId:deniedId,consumerId:"denied-check"})).workspace,null);
  assert.equal((await direct(owner,{action:"full.internal.workspace.snapshot",input:{taskSessionId:mainId}})).status,409);
  // A junction is available to unprivileged Windows fixture processes.
  const alias=path.join(allowed,"outside-alias");
  await fs.symlink(home,alias,process.platform==="win32"?"junction":"dir");
  await denied(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:"outside-alias/secrets.json"});
  console.log("PASS real Core workspace admission, main/shared/non-code binding, bounded reads, root and account isolation");
  const isolatedId=await newSession("isolated-workspace");
  const isolatedInput={taskSessionId:isolatedId,kind:"git",repoPath:allowed};
  const isolated=await call(owner,"full.workspace.ensure",isolatedInput);
  assert.equal(isolated.binding.mode,"isolated");assert.equal(isolated.binding.state,"ready");
  assert.equal(isolated.binding.rootRef,undefined);
  assert.equal((await call(owner,"full.workspace.ensure",isolatedInput)).binding.workspaceId,isolated.binding.workspaceId);
  assert.equal((await call(owner,"full.workspace.read",{taskSessionId:isolatedId,relativePath:"fixture.txt"})).content,"unchanged");
  const isolatedRoot=path.join(allowed,".workspace","worktrees","full-"+isolated.binding.workspaceId);
  assert.equal(await fs.readFile(path.join(isolatedRoot,"src.ts"),"utf8"),"export function relayValue(){ return 1; }\n");
  await denied(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:".workspace/worktrees/full-"+isolated.binding.workspaceId+"/src.ts"});
  await denied(reader.token,"full.workspace.read",{taskSessionId:isolatedId,relativePath:"src.ts"});
  const readerId=(await call(reader.token,"full.session.list",{})).items[0].taskSessionId;
  await denied(reader.token,"full.workspace.ensure",{taskSessionId:readerId,kind:"git",repoPath:allowed});
  console.log("PASS actual Git isolated worktree provisioning, stable resume, terminal grant and cross-owner denial");
  const refresh=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(refresh.published,true,JSON.stringify(refresh));
  assert.ok(refresh.baselineRevision?.generation>=1);
  const search=await call(owner,"full.intelligence.search",{taskSessionId:isolatedId,query:"relayValue"});
  assert.ok(search.results?.length>0,JSON.stringify(search));
  const symbols=await call(owner,"full.intelligence.symbols",{taskSessionId:isolatedId,query:"relayValue"});
  assert.ok(symbols.symbols?.some(s=>s.name==="relayValue")||symbols.results?.some(s=>s.name==="relayValue"),JSON.stringify(symbols));
  const dependencies=await call(owner,"full.intelligence.dependencies",{taskSessionId:isolatedId,files:["src.ts"],direction:"consumers"});
  assert.ok(JSON.stringify(dependencies).includes("src.test.ts"),JSON.stringify(dependencies));
  const contextInput={taskSessionId:isolatedId,consumerId:"intelligence-one",query:"relayValue",requirements:["Preserve isolated checkout"]};
  const firstContext=(await call(owner,"full.intelligence.context",contextInput)).pack;
  assert.equal(firstContext.mode,"full");
  assert.ok(firstContext.items.some(x=>x.kind==="user-requirement"));
  assert.ok(firstContext.items.some(x=>x.kind==="symbol"));
  const contextAck=await call(owner,"full.intelligence.acknowledge",{taskSessionId:isolatedId,consumerId:contextInput.consumerId,deliveryId:firstContext.deliveryId});
  assert.equal(contextAck.acknowledged,true);
  const delta=(await call(owner,"full.intelligence.context",{...contextInput,cursor:contextAck.cursor})).pack;
  assert.equal(delta.mode,"delta");
  assert.equal((await call(owner,"full.intelligence.context",{...contextInput,consumerId:"intelligence-two",cursor:contextAck.cursor})).pack.mode,"full");
  await denied(reader.token,"full.intelligence.search",{taskSessionId:isolatedId,query:"relayValue"});
  assert.equal((await call(owner,"full.intelligence.context",{taskSessionId:researchId,consumerId:"research"})).freshness,"session-metadata");
  // Actual scoped edits use the existing FileManager, not a fixture writer.
  const patch={taskSessionId:isolatedId,operations:[{op:"edit",relativePath:"src.ts",edits:[{oldText:"return 1",newText:"return 2"}]},{op:"create",relativePath:"scoped.txt",content:"scoped"}]};
  const patched=await call(owner,"full.workspace.edit",patch);
  assert.equal(patched.succeeded,2,JSON.stringify(patched));assert.equal(patched.atomicity,"per-file");
  assert.equal(patched.requiresIntelligenceRefresh,true);
  const stale=await call(owner,"full.workspace.edit",patch);assert.equal(stale.failed,2);
  assert.equal((await call(owner,"full.workspace.read",{taskSessionId:isolatedId,relativePath:"scoped.txt"})).content,"scoped");
  await denied(reader.token,"full.workspace.edit",patch);
  await denied(owner,"full.workspace.edit",{...patch,operations:[{op:"create",relativePath:"../escape.txt",content:"bad"}]});
  await denied(owner,"full.workspace.edit",{...patch,operations:[{op:"create",relativePath:".git/config",content:"bad"}]});
  const aliasEdit=await call(owner,"full.workspace.edit",{taskSessionId:mainId,operations:[{op:"create",relativePath:"outside-alias/escape.txt",content:"bad"}]});
  assert.equal(aliasEdit.failed,1);
  await assert.rejects(fs.access(path.join(home,"escape.txt")));
  console.log("PASS scoped exact edits, create/no-clobber, stale replacement, ACL and junction denial");
  await fs.writeFile(path.join(isolatedRoot,".env"),"RELAY_FIXTURE_SENSITIVE_8118=true\n");
  const refreshed=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(refreshed.published,true,JSON.stringify(refreshed));
  const impact=await call(owner,"full.intelligence.impact",{taskSessionId:isolatedId,baseGeneration:refresh.baselineRevision.generation,mandatoryChecks:["fixture-test"]});
  assert.ok(impact.currentRevision.generation>impact.baseRevision.generation);
  assert.ok(impact.changes.some(x=>x.path==="src.ts"&&x.kind==="modified"));
  assert.ok(impact.consumers.some(x=>x.path==="src.test.ts"));
  assert.deepEqual(impact.mandatoryChecks,["fixture-test"]);
  const secretSearch=await call(owner,"full.intelligence.search",{taskSessionId:isolatedId,query:"RELAY_FIXTURE_SENSITIVE_8118"});
  assert.equal(secretSearch.results.length,0);
  assert.equal(await fs.readFile(path.join(allowed,"src.ts"),"utf8"),"export function relayValue(){ return 1; }\n");
  console.log("PASS real remote index, symbol graph, context ACK/delta, impact after external edit and sensitive-file exclusion");
  const mcp=async(token,operation,input)=>{
    const response=await fetch(base+"/mcp?key="+encodeURIComponent(token),{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"full_session",arguments:{agentId,operation,input}}}),signal:AbortSignal.timeout(20000)});
    const body=await response.text();assert.ok(response.ok,body);
    const line=body.split(/\r?\n/).find(x=>x.startsWith("data: "));
    const rpc=JSON.parse(line?line.slice(6):body);assert.ok(rpc.result?.content?.[0]?.text,body);
    return {error:rpc.result.isError===true,payload:JSON.parse(rpc.result.content[0].text)};
  };
  const ownMcp=await mcp(owner,"full.session.snapshot",{taskSessionId:id});
  assert.equal(ownMcp.error,false,JSON.stringify(ownMcp));assert.equal(ownMcp.payload.payload.result.session.taskSessionId,id);
  assert.equal((await mcp(reader.token,"full.session.snapshot",{taskSessionId:id})).error,true);
  console.log("PASS MCP full_session uses authenticated Worker principal");
  const getRevision=async()=>(await call(owner,"full.session.snapshot",{taskSessionId:isolatedId})).session.revision;
  const diagnosticsInput={taskSessionId:isolatedId};
  let verificationEvidenceId=null,diagnosticsCursor=null,durableJobId=null,runningJobId=null;
  if(raw.capabilities.includes("full.jobs")){
    const command={taskSessionId:isolatedId,idempotencyKey:"native-exit",command:"Write-Output 'native-fixture'; [IO.File]::WriteAllText((Join-Path (Get-Location) 'job-marker.txt'),'owned'); exit 7",timeoutMs:10000};
    const started=await call(owner,"full.job.start",command);
    durableJobId=started.job.jobId;
    const jobInput={taskSessionId:isolatedId,jobId:durableJobId};
    const complete=await waitFor("native terminal exit",async()=>{
      const value=await call(owner,"full.job.status",jobInput);
      return value.job.state==="exited"&&!value.liveOwner?value:false;
    });
    assert.equal(complete.job.exitCode,7);assert.equal(complete.liveOwner,false);
    const output=await call(owner,"full.job.read",jobInput);
    assert.equal(output.outputAvailable,true);assert.ok(output.chunks.some(x=>x.text.includes("native-fixture")));
    assert.equal(await fs.readFile(path.join(isolatedRoot,"job-marker.txt"),"utf8"),"owned");
    await assert.rejects(fs.access(path.join(allowed,"job-marker.txt")));
    assert.equal((await call(owner,"full.job.start",command)).job.jobId,durableJobId);
    await denied(owner,"full.job.start",{...command,command:"Write-Output 'different'"});
    await denied(reader.token,"full.job.status",jobInput);
    await denied(reader.token,"full.job.read",jobInput);
    await denied(reader.token,"full.job.cancel",jobInput);
    // First product demo: explicit criteria, real isolated implementation,
    // native execution of an actual node:test assertion and durable evidence.
    const taskSessionId=isolatedId;
    const checkCommand="node --test src.verify.test.mjs; exit $LASTEXITCODE";
    const mutationCommand="Set-Content -Path scoped.txt -Value 'changed-during-check' -NoNewline; exit 0";
    const planInput={taskSessionId,requirements:[{requirementId:"value",title:"relayValue returns 2"}],
      checks:[{checkId:"unit",title:"Actual Node unit test",requirementIds:["value"],mandatory:true,command:checkCommand,timeoutMs:15000,paths:["src.ts","src.verify.test.mjs"]},
        {checkId:"mutation",title:"Input stability negative case",requirementIds:["value"],mandatory:false,command:mutationCommand,timeoutMs:10000,paths:["scoped.txt"]}],
      risk:"normal",knownImplementationComplete:true,staticReviewComplete:false};
    const planBlocked=await call(owner,"full.verification.plan",{...planInput,expectedRevision:await getRevision()});
    assert.equal(planBlocked.eligibleForExecution,false);
    const jobCheck={taskSessionId,verificationCheckId:"unit",command:checkCommand,timeoutMs:15000};
    await denied(owner,"full.job.start",{...jobCheck,idempotencyKey:"unreviewed-check"});
    const planned=await call(owner,"full.verification.plan",{...planInput,staticReviewComplete:true,expectedRevision:await getRevision()});
    assert.equal(planned.eligibleForExecution,true);
    assert.ok(!JSON.stringify(planned).includes(checkCommand));
    await denied(owner,"full.job.start",{...jobCheck,idempotencyKey:"wrong-check",command:"exit 0"});
    await denied(owner,"full.verification.record",{taskSessionId,jobId:durableJobId,expectedRevision:await getRevision()});
    await denied(owner,"full.verification.record",{taskSessionId,jobId:durableJobId,expectedRevision:await getRevision(),outcome:"pass"});
    await denied(reader.token,"full.verification.assess",{taskSessionId});
    await denied(reader.token,"full.verification.plan",{...planInput,expectedRevision:await getRevision()});
    const assess=()=>call(owner,"full.verification.assess",{taskSessionId});
    assert.equal((await assess()).checks.find(c=>c.checkId==="unit").status,"not-run");
    const runCheck=async(key,options=jobCheck)=>{
      const start=await call(owner,"full.job.start",{...options,idempotencyKey:key});
      const target={taskSessionId,jobId:start.job.jobId};
      const final=await waitFor("verification job "+key,async()=>{
        const state=await call(owner,"full.job.status",target);
        return state.job.state==="exited"&&!state.liveOwner?state:false;
      });
      return {target,final:final.job};
    };
    const record=async target=>call(owner,"full.verification.record",{...target,expectedRevision:await getRevision()});
    const testPass=await runCheck("actual-test-pass");
    assert.equal(testPass.final.exitCode,0,JSON.stringify(testPass));
    assert.equal(testPass.final.verification.observationState,"stable");
    assert.equal((await assess()).qaStatus,"not-passed");
    const passed=await record(testPass.target);
    assert.equal(passed.evidence.outcome,"pass");
    verificationEvidenceId=passed.evidence.evidenceId;
    assert.equal((await record(testPass.target)).disposition,"retry");
    assert.equal((await assess()).qaStatus,"checks-passed");
    const firstDiagnostic=await call(owner,"full.diagnostics.snapshot",diagnosticsInput);
    assert.equal(firstDiagnostic.gates.recordedEvidence,1);
    assert.equal(firstDiagnostic.gates.qaStatus,"not-assessed");
    assert.ok(firstDiagnostic.activity.events.some(e=>e.action==="full.verification.record"&&e.timing.source==="monotonic-local"));
    assert.equal(firstDiagnostic.live.activeReservations,0);
    assert.ok(!JSON.stringify(firstDiagnostic).includes(checkCommand));
    await denied(reader.token,"full.diagnostics.snapshot",diagnosticsInput);
    await denied(reader.token,"full.verification.record",{...testPass.target,expectedRevision:await getRevision()});
    const exactEdit=async(relativePath,oldText,newText)=>{
      const result=await call(owner,"full.workspace.edit",{taskSessionId,operations:[{op:"edit",relativePath,edits:[{oldText,newText}]}]});
      assert.equal(result.succeeded,1,JSON.stringify(result));
    };
    await exactEdit("scoped.txt","scoped","unrelated");
    assert.equal((await assess()).checks.find(c=>c.checkId==="unit").status,"pass");
    await exactEdit("src.ts","return 2","return 3");
    assert.equal((await assess()).checks.find(c=>c.checkId==="unit").status,"stale");
    const failure=await runCheck("actual-test-fail");
    assert.notEqual(failure.final.exitCode,0);
    assert.equal((await assess()).checks.find(c=>c.checkId==="unit").status,"unknown");
    assert.equal((await record(failure.target)).evidence.outcome,"fail");
    assert.equal((await assess()).checks.find(c=>c.checkId==="unit").status,"fail");
    const mutating=await runCheck("actual-input-mutation",{taskSessionId,verificationCheckId:"mutation",command:mutationCommand,timeoutMs:10000});
    assert.equal(mutating.final.exitCode,0);
    assert.equal(mutating.final.verification.observationState,"changed");
    assert.equal((await record(mutating.target)).evidence.outcome,"unknown");
    await exactEdit("src.ts","return 3","return 2");
    const recheck=await runCheck("actual-test-recheck");
    assert.equal(recheck.final.exitCode,0);
    const latestEvidence=await record(recheck.target);
    verificationEvidenceId=latestEvidence.evidence.evidenceId;
    const review=await assess();
    assert.equal(review.qaStatus,"checks-passed");assert.equal(review.requirements[0].status,"checks-passed");
    const resumedPack=(await call(owner,"full.intelligence.context",{...contextInput,consumerId:"demo-review"})).pack;
    assert.ok(resumedPack.items.some(i=>i.kind==="verification-plan"));
    assert.ok(resumedPack.items.some(i=>i.kind==="observed-evidence"&&i.content.evidenceId===verificationEvidenceId));
    const nextDiagnostic=await call(owner,"full.diagnostics.snapshot",{...diagnosticsInput,cursor:firstDiagnostic.activity.cursor});
    assert.ok(nextDiagnostic.activity.events.length>0);
    assert.equal(nextDiagnostic.gates.recordedEvidence,4);
    diagnosticsCursor=nextDiagnostic.activity.cursor;
    console.log("PASS actual node:test implementation journey, declared check gate, durable pass/fail, selective stale/unknown evidence, scoped diagnostics and review context");
    const legacyJob=await direct(owner,{action:"terminal.start",command:"Start-Sleep -Seconds 15",cwd:allowed});
    assert.ok(legacyJob.data.payload?.sessionId,JSON.stringify(legacyJob));
    await denied(owner,"full.job.start",{...command,idempotencyKey:"legacy-conflict"});
    const killed=await direct(owner,{action:"terminal.kill",sessionId:legacyJob.data.payload.sessionId});
    assert.ok(killed.ok,JSON.stringify(killed));
    await waitFor("legacy fixture stopped",async()=>{
      const list=await direct(owner,{action:"terminal.list"});
      return Array.isArray(list.data.payload)&&list.data.payload.every(s=>s.status!=="running");
    });
    const long=await call(owner,"full.job.start",{taskSessionId:isolatedId,idempotencyKey:"native-cancel",command:"Start-Sleep -Seconds 20",timeoutMs:25000});
    runningJobId=long.job.jobId;
    const liveDiagnostic=await call(owner,"full.diagnostics.snapshot",diagnosticsInput);
    assert.ok(liveDiagnostic.live.activeReservations>=1);
    assert.ok(liveDiagnostic.jobs.some(j=>j.jobId===runningJobId&&j.state==="running"));
    assert.ok(liveDiagnostic.claimSummary.unresolved>=1);
    const deniedLegacy=await direct(owner,{action:"fs.write",path:path.join(allowed,"legacy-conflict.txt"),content:"bad"});
    assert.equal(deniedLegacy.data.payload?.ok,false,JSON.stringify(deniedLegacy));
    await assert.rejects(fs.access(path.join(allowed,"legacy-conflict.txt")));
    console.log("PASS real native terminal launch, nonzero exit, scoped cwd, output, idempotency, ACL and legacy conflict guard");
  }else await denied(owner,"full.job.start",{taskSessionId:isolatedId,idempotencyKey:"unsupported",command:"echo fixture"});
  const drain=await direct(owner,{action:"agent.lifecycle.drain"});
  assert.ok(drain.data.payload?.ok,JSON.stringify(drain));
  if(runningJobId){
    const blockedRestart=await direct(owner,{action:"agent.lifecycle.restart"});
    assert.equal(blockedRestart.data.payload?.ok,false);
    const cancelInput={taskSessionId:isolatedId,jobId:runningJobId};
    const cancel=await call(owner,"full.job.cancel",cancelInput);
    assert.equal(cancel.requested,true);assert.equal(cancel.stopConfirmed,false);
    const stopped=await waitFor("native cancellation and durable release",async()=>{
      const value=await call(owner,"full.job.status",cancelInput);
      return value.job.state==="cancelled"&&!value.liveOwner?value:false;
    });
    assert.equal(stopped.job.stopReason,"cancelled");
    assert.equal((await call(owner,"full.job.reconcile",cancelInput)).released,true);
    console.log("PASS drain blocks restart until confirmed tree cancellation and durable claim release");
  }
  const restart=await direct(owner,{action:"agent.lifecycle.restart"});
  assert.ok(restart.data.payload?.ok,JSON.stringify(restart));
  const restored=await waitFor("restarted Full session",async()=>{
    const r=await rawCall(owner,"full.session.snapshot",{taskSessionId:id,consumerId:"chat-one",cursor:snapshot.cursor});
    return succeeded(r)&&r.data.payload.result.cursor.producerEpoch!==snapshot.cursor.producerEpoch?r.data.payload.result:null;
  },45000);
  assert.deepEqual(restored.session.facts,snapshot.session.facts);assert.equal(restored.session.revision,2);assert.equal(restored.gap,true);
  assert.equal((await call(owner,"full.workspace.read",{taskSessionId:mainId,relativePath:"fixture.txt"})).content,"unchanged");
  assert.ok((await call(owner,"full.workspace.read",{taskSessionId:isolatedId,relativePath:"src.ts"})).content.includes("return 2"));
  await denied(owner,"full.intelligence.search",{taskSessionId:isolatedId,query:"relayValue"});
  const afterRefresh=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(afterRefresh.published,true);
  assert.ok(afterRefresh.baselineRevision.generation>impact.currentRevision.generation);
  assert.equal((await call(owner,"full.intelligence.context",{...contextInput,cursor:contextAck.cursor})).pack.mode,"full");
  if(durableJobId){
    const jobInput={taskSessionId:isolatedId,jobId:durableJobId};
    assert.equal((await call(owner,"full.job.status",jobInput)).job.exitCode,7);
    assert.equal((await call(owner,"full.job.read",jobInput)).outputAvailable,false);
    const state=await call(owner,"full.session.snapshot",{taskSessionId:isolatedId});
    assert.equal(state.claimSummary.unresolved,0);assert.equal(state.jobSummary.unresolved,0);
  }
  if(verificationEvidenceId){
    const resume=await call(owner,"full.session.ensure",{intent:"resume",taskSessionId:isolatedId,idempotencyKey:"demo-resume"});
    assert.equal(resume.session.taskSessionId,isolatedId);
    const verification=await call(owner,"full.verification.assess",{taskSessionId:isolatedId});
    assert.equal(verification.qaStatus,"checks-passed");
    assert.equal(verification.checks.find(c=>c.checkId==="unit").evidence[0].evidenceId,verificationEvidenceId);
    const recoveredDiagnostic=await call(owner,"full.diagnostics.snapshot",{...diagnosticsInput,cursor:diagnosticsCursor});
    assert.equal(recoveredDiagnostic.activity.gap,true);
    assert.equal(recoveredDiagnostic.gates.recordedEvidence,4);
    assert.equal(recoveredDiagnostic.claimSummary.unresolved,0);
    assert.equal(recoveredDiagnostic.jobSummary.unresolved,0);
    const resumed=(await call(owner,"full.intelligence.context",{...contextInput,consumerId:"demo-second-chat"})).pack;
    assert.ok(resumed.items.some(i=>i.kind==="verification-plan"));
    assert.ok(resumed.items.some(i=>i.kind==="observed-evidence"&&i.content.evidenceId===verificationEvidenceId));
    console.log("PASS first-demo resume: persisted plan/evidence and scoped diagnostics after actual runner restart");
  }
  console.log("PASS real CLI restart, verified cache reactivation, durable SQLite, jobs and workspace continuity");
  console.log(JSON.stringify({ok:true,node:process.version,schema:raw.schema.writeVersion,artifactVersion:raw.version,fixtureTrust:true}));
}catch(error){
  console.error("Runner log:",runnerLogs);console.error("Worker log:",workerLogs);throw error;
}finally{
  // Request a normal managed-runner disconnect, not Windows TerminateProcess.
  // Forced termination is not proof that SQLite ownership was released.
  let clean=true;
  try{
    if(running(runner)){
      if(runner.connected)runner.disconnect();else runner.kill("SIGTERM");
      await waitFor("fixture runner exit",()=>!running(runner),25000);
      assert.equal(runner.exitCode,0,"fixture runner shutdown must be clean");
    }
    if(dbFile){
      try{await fs.access(dbFile);
        await waitFor("fixture store owner released",()=>{
          const db=new DatabaseSync(dbFile,{readOnly:true});
          try{return db.prepare("SELECT epoch FROM store_owner WHERE id=1").get()?.epoch===null;}
          finally{db.close();}
        },15000);
      }catch(error){if(error.code!=="ENOENT")throw error;}
    }
  }catch(error){clean=false;console.error("Fixture drain not confirmed:",error.message);stopTree(runner);}
  stopTree(worker);
  if(running(worker))await waitFor("fixture Worker exit",()=>!running(worker),10000).catch(()=>{clean=false;});
  if(clean)await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:200});
  else{console.error("Fixture retained:",root);process.exitCode=1;}
}
