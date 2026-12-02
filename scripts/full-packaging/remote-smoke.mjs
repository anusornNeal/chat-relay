import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {generateKeyPairSync,sign,randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {DatabaseSync} from "node:sqlite";
import {provisionOperatorFixture} from "../../test/operator-fixture.mjs";
import {fullStateDirectory,supportedFullNode} from "../../cli/full-launch.mjs";
import {processTreeSnapshot} from "./performance-processes.mjs";
import {jobIsSettled} from "../../packages/full-contracts/index.mjs";

// Only a freshly spawned local Worker, disposable credentials and test trust.
assert.ok(supportedFullNode());
const repo=fileURLToPath(new URL("../../",import.meta.url));
const candidate=path.resolve(process.argv[2]||"");
const raw=JSON.parse(await fs.readFile(path.join(candidate,"manifest.unsigned.json"),"utf8"));
assert.equal(raw.metadata.mode,"headless");assert.equal(raw.schema.writeVersion,3);
const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-remote-smoke-"));
const home=path.join(root,"home"),allowed=path.join(root,"allowed"),source=path.join(root,"source");
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// The installed provider runs PowerShell on Windows and /bin/sh on Linux.
// Keep Windows fixture commands unchanged; quote exact Node argv on POSIX.
const posixQuote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const platformCommand=(windowsCommand,nodeScript)=>process.platform==="win32"?windowsCommand:
  posixQuote(process.execPath)+" --eval "+posixQuote(nodeScript);
let worker,runner,dbFile,runnerLogs="",workerLogs="";
const duplicateRunners=[];
const linuxSignaler=path.join(root,"owned-host-pidfd-fixture");
const crashOwnedHost=host=>{
  if(process.platform==="linux"){
    // Test-only pidfd opens before validating the captured /proc start ticks.
    // Never signal a replacement process that reused this numeric PID.
    assert.match(host.birth,/^\d+$/);
    execFileSync(linuxSignaler,[String(host.pid),host.birth],{timeout:5000,stdio:"pipe"});
  }else{
    assert.equal(process.platform,"win32","no native crash-provider claim for this platform");
    assert.ok(Number.isSafeInteger(host.pid)&&host.pid>0&&host.pid<=0xffffffff);
    assert.match(host.birth,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/);
    // The PID is used only to acquire a non-inheritable OS process handle.
    // Creation time, termination and exit observation all use that same handle;
    // a replacement PID is never looked up or signaled after the identity check.
    const script="$ErrorActionPreference='Stop'\nAdd-Type -TypeDefinition @'\n"+
      "using System;\nusing System.ComponentModel;\nusing System.Globalization;\nusing System.Runtime.InteropServices;\n"+
      "public static class RelayOwnedFullHostCrash {\n"+
      "  [StructLayout(LayoutKind.Sequential)] public struct FileTime { public uint Low; public uint High; }\n"+
      "  [DllImport(\"kernel32.dll\", SetLastError=true)] static extern IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint pid);\n"+
      "  [DllImport(\"kernel32.dll\", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool GetProcessTimes(IntPtr handle, out FileTime created, out FileTime exited, out FileTime kernel, out FileTime user);\n"+
      "  [DllImport(\"kernel32.dll\", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool TerminateProcess(IntPtr handle, uint exitCode);\n"+
      "  [DllImport(\"kernel32.dll\", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);\n"+
      "  [DllImport(\"kernel32.dll\", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool CloseHandle(IntPtr handle);\n"+
      "  public static void StopExact(uint pid, string expectedBirth) {\n"+
      "    const uint Terminate=0x0001, QueryLimited=0x1000, Synchronize=0x00100000, Timeout=0x00000102, Failed=0xffffffff;\n"+
      "    IntPtr handle=OpenProcess(Terminate|QueryLimited|Synchronize, false, pid);\n"+
      "    if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), \"owned_host_open_failed\");\n"+
      "    try {\n"+
      "      FileTime created, exited, kernel, user;\n"+
      "      if(!GetProcessTimes(handle,out created,out exited,out kernel,out user)) throw new Win32Exception(Marshal.GetLastWin32Error(), \"owned_host_time_failed\");\n"+
      "      long ticks=((long)created.High<<32)|created.Low;\n"+
      "      string actual=DateTime.FromFileTimeUtc(ticks).ToString(\"o\",CultureInfo.InvariantCulture);\n"+
      "      if(!String.Equals(actual,expectedBirth,StringComparison.Ordinal)) throw new InvalidOperationException(\"owned_host_identity_changed\");\n"+
      "      uint before=WaitForSingleObject(handle,0);\n"+
      "      if(before==Failed) throw new Win32Exception(Marshal.GetLastWin32Error(), \"owned_host_wait_failed\");\n"+
      "      if(before!=Timeout) throw new InvalidOperationException(\"owned_host_not_running\");\n"+
      "      if(!TerminateProcess(handle,137)) throw new Win32Exception(Marshal.GetLastWin32Error(), \"owned_host_terminate_failed\");\n"+
      "      uint stopped=WaitForSingleObject(handle,5000);\n"+
      "      if(stopped==Failed) throw new Win32Exception(Marshal.GetLastWin32Error(), \"owned_host_wait_failed\");\n"+
      "      if(stopped!=0) throw new InvalidOperationException(\"owned_host_exit_unconfirmed\");\n"+
      "    } finally { CloseHandle(handle); }\n"+
      "  }\n}\n'@ -Language CSharp -ErrorAction Stop\n"+
      "[RelayOwnedFullHostCrash]::StopExact("+host.pid+",'"+host.birth+"')\n"+
      "[pscustomobject]@{ok=$true;pid="+host.pid+";birth='"+host.birth+"';method='held-process-handle';exitObserved=$true}|ConvertTo-Json -Compress";
    const shell=path.join(process.env.SystemRoot||"C:\\Windows","System32/WindowsPowerShell/v1.0/powershell.exe");
    const receipt=JSON.parse(execFileSync(shell,["-NoLogo","-NoProfile","-NonInteractive","-Command",script],
      {timeout:15000,maxBuffer:1024*1024,encoding:"utf8",windowsHide:true}).trim().replace(/^\uFEFF/,""));
    assert.deepEqual(receipt,{ok:true,pid:host.pid,birth:host.birth,method:"held-process-handle",exitObserved:true});
    console.log("OBSERVED owned Windows host crash "+JSON.stringify(receipt));
  }
};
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
  if(process.platform==="linux"&&raw.capabilities.includes("full.jobs.recovery")){
    // QA-only dependency; ordinary installed operation never compiles a helper.
    execFileSync("gcc",["-std=c11","-O2","-Wall","-Wextra","-Werror","-D_FORTIFY_SOURCE=2",
      "-fstack-protector-strong","-fPIE","-pie","-Wl,-z,relro,-z,now",
      fileURLToPath(new URL("../../test/full-resources/linux-pidfd-fixture.c",import.meta.url)),"-o",linuxSignaler],
      {timeout:120000,stdio:"inherit"});
  }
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
  await fs.writeFile(path.join(home,"fixture-release.json"),JSON.stringify({headlessVersion:raw.version,trustedKeys:{fixture:publicKey.export({type:"spki",format:"pem"})},sourceDirectory:source}));
  const port=await allocatePort(),base="http://127.0.0.1:"+port;
  worker=spawn(process.execPath,[path.join(path.dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),"bin/wrangler.js"),"dev","--local","--ip","127.0.0.1","--port",String(port),"--persist-to",path.join(root,"worker"),"--var","AGENT_TOKEN:test-agent","--var","CALLER_TOKEN:test-caller","--var","ADMIN_TOKEN:test-admin","--var","OPENAI_APPS_CHALLENGE:test-openai-apps-challenge"],{cwd:repo,env:childEnv,stdio:["ignore","pipe","pipe"],windowsHide:true});
  for(const stream of [worker.stdout,worker.stderr])stream.on("data",chunk=>{workerLogs=(workerLogs+chunk).slice(-6000);});
  await waitFor("local Worker",async()=>(await fetch(base+"/admin/state",{headers:{authorization:"Bearer test-admin"},signal:AbortSignal.timeout(2000)})).ok,45000);
  const suffix=randomUUID().slice(0,8),agentId="full-"+suffix;
  const creds=await provisionOperatorFixture(base,{userId:"owner-"+suffix,name:"Fixture owner",agentId,agentName:"Fixture agent"});
  const owner=creds.userToken;
  const config={relayUrl:base,user:creds.user,agentId,agentName:"Fixture agent",allowedRoots:allowed,terminalEnabled:true,desktopEnabled:process.platform==="win32"&&raw.capabilities.includes("full.desktop"),credentialStorage:"file"};
  await fs.writeFile(path.join(home,"config.json"),JSON.stringify(config));
  await fs.writeFile(path.join(home,"secrets.json"),JSON.stringify({userToken:owner,agentToken:creds.agentToken}),{mode:0o600});
  dbFile=path.join(fullStateDirectory(home,config),"sessions.sqlite");
  const runnerArgs=[path.join(repo,"scripts/full-packaging/fixture-remote.mjs"),"remote","--full","--headless","--plain"];
  const runnerEnv={...childEnv,CHAT_RELAY_HOME:home,CHAT_RELAY_SECRET_STORE:"file",CHAT_RELAY_USAGE_DISABLED:"1"};
  runner=spawn(process.execPath,runnerArgs,{cwd:repo,env:runnerEnv,stdio:["ignore","pipe","pipe","ipc"],windowsHide:true});
  for(const stream of [runner.stdout,runner.stderr])stream.on("data",chunk=>{runnerLogs=(runnerLogs+chunk).slice(-6000);});
  const post=async(route,token,body)=>{
    const res=await fetch(base+route,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    return {status:res.status,ok:res.ok,data:await res.json()};
  };
  const direct=(token,payload)=>post("/relay?agentId="+agentId,token,{payload});
  const mcp=async(token,operation,input)=>{
    const response=await fetch(base+"/mcp?key="+encodeURIComponent(token),{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"full_session",arguments:{agentId,operation,input}}}),signal:AbortSignal.timeout(20000)});
    const body=await response.text();assert.ok(response.ok,body);
    const line=body.split(/\r?\n/).find(x=>x.startsWith("data: "));
    const rpc=JSON.parse(line?line.slice(6):body);assert.ok(rpc.result?.content?.[0]?.text,body);
    return {error:rpc.result.isError===true,payload:JSON.parse(rpc.result.content[0].text)};
  };
  const rawCall=async(token,operation,input)=>{const response=await mcp(token,operation,input);return {status:200,ok:!response.error,data:response.payload};};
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
    const missing=["full.sessions",...(raw.capabilities.includes("full.sessions.lifecycle")?["full.sessions.lifecycle"]:[]),"full.workspace.readonly","full.workspace.isolated","full.workspace.edit",...(["full.intelligence","full.verification"].filter(cap=>raw.capabilities.includes(cap))),"full.diagnostics",...(raw.capabilities.includes("full.jobs")?["full.jobs"]:[])].filter(cap=>!caps.includes(cap));
    if(missing.length)throw new Error("missing capabilities: "+missing.join(", "));
    return r.data.payload;
  };
  await waitFor("verified Full agent",configReady,45000);
  console.log("PASS signed candidate -> actual CLI -> supervised host -> local Worker");

  if(process.argv.includes("--auto-session-only")){
    const rpc=async(token,name,args,conversation,transport)=>{
      const response=await fetch(base+"/mcp?key="+encodeURIComponent(token),{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream",...(transport?{"mcp-session-id":transport}:{})},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args,...(conversation?{_meta:{"openai/session":conversation}}:{})}}),signal:AbortSignal.timeout(20000)});
      const body=await response.text();assert.ok(response.ok,body);
      const line=body.split(/\r?\n/).find(x=>x.startsWith("data: "));
      const value=JSON.parse(line?line.slice(6):body);
      assert.ok(value.result?.content?.[0]?.text,body);
      assert.notEqual(value.result.isError,true,body);
      return JSON.parse(value.result.content[0].text);
    };
    const fixtureFile=path.join(allowed,"fixture.txt"),prepare=async(token,conversation)=>rpc(token,"learn_prepare",{query:"Read fixture",phase:"read",projectKey:"fixture",agentId,cwd:allowed},conversation);
    const read=async(token,conversation,transport)=>{const result=await rpc(token,"read_file",{agentId,path:fixtureFile},conversation,transport);assert.equal(result.payload?.content,"unchanged",JSON.stringify(result));};
    const list=async(token=owner)=>(await call(token,"full.session.list",{})).items;
    const gitList=()=>execFileSync("git",["-C",allowed,"worktree","list","--porcelain"],{encoding:"utf8",windowsHide:true});
    const before=gitList();
    assert.equal((await list()).length,0);
    await prepare(owner,"qa-chat-a");await prepare(owner,"qa-chat-b");
    await Promise.all([read(owner,"qa-chat-a"),read(owner,"qa-chat-a"),read(owner,"qa-chat-b")]);
    const sessions=await waitFor("two durable automatic sessions",async()=>{const rows=await list();return rows.length===2?rows:null;});
    const ids=sessions.map(s=>s.taskSessionId).sort();
    for(const taskSessionId of ids)assert.equal((await call(owner,"full.session.snapshot",{taskSessionId})).workspace,null);
    await read(owner,"qa-chat-a");
    await read(owner,undefined);
    await read(owner,undefined,"transport-only");
    const reader=await admin("/admin/users",{id:"auto-reader-"+suffix,name:"Read-only fixture"});
    await admin("/admin/grants",{userId:reader.user.id,agentId,scopes:["read"]});
    await waitFor("read grant",async()=>succeeded(await rawCall(reader.token,"full.session.list",{})));
    await prepare(reader.token,"qa-chat-a");await read(reader.token,"qa-chat-a");
    const spoof=await post("/relay?agentId="+agentId,reader.token,{payload:{action:"fs.read",path:fixtureFile},autoSession:{accountId:creds.user.id,activityId:"act_"+"f".repeat(20)}});
    assert.ok(spoof.ok&&spoof.data.payload?.content==="unchanged",JSON.stringify(spoof));
    await pause(250);
    assert.deepEqual((await list()).map(s=>s.taskSessionId).sort(),ids);
    assert.equal((await list(reader.token)).length,0);
    assert.equal(gitList(),before);
    console.log(JSON.stringify({ok:true,automaticSessions:2,concurrentCallsDeduplicated:true,unreliableIdentityUnassigned:true,readOnlyUnassigned:true,spoofRejected:true,worktreesCreated:0,scope:"actual local MCP Worker, authenticated WebSocket, installed fixture Full Core and durable host"}));
  }else{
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
  const isolatedInput={taskSessionId:isolatedId,kind:"git",mode:"isolated",repoPath:allowed};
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
  // A shared checkout needs read/write; only provisioning requires terminal.
  await denied(reader.token,"full.workspace.ensure",{taskSessionId:readerId,kind:"git",mode:"isolated",repoPath:allowed});
  assert.equal((await call(reader.token,"full.workspace.ensure",{taskSessionId:readerId,kind:"git",repoPath:allowed})).binding.mode,"shared");
  console.log("PASS actual Git isolated worktree provisioning, stable resume, terminal grant and cross-owner denial");
  if(raw.capabilities.includes("full.intelligence.batch")){
    const batchInput={taskSessionId:isolatedId,queries:[{kind:"symbols",query:"relayValue"},{kind:"dependencies",files:["src.ts"],direction:"consumers"}],readPaths:["src.ts","src.test.ts"]};
    const batch=await call(owner,"full.intelligence.refresh",batchInput);
    assert.equal(batch.published,true);assert.equal(batch.batchComplete,true);
    assert.ok(batch.queries.every(item=>item.ok));assert.ok(batch.reads.every(item=>item.ok));
    assert.ok(batch.reads[0].content.includes("return 1"));
    assert.ok(JSON.stringify(batch.queries[1].result).includes("src.test.ts"));
    assert.ok(Buffer.byteLength(JSON.stringify(batch))<=40000);
    await denied(reader.token,"full.intelligence.refresh",batchInput);
    await denied(owner,"full.intelligence.refresh",{...batchInput,readPaths:["../secrets.json"]});
    console.log("PASS installed MCP batch retrieval, bounded fresh sources, ACL and traversal denial");
  }
  if(raw.capabilities.includes("full.intelligence.task-context")){
    const taskContext={consumerId:"instant-smoke",query:"Reuse relayValue",requirements:["Preserve relayValue behavior"],phase:"implement"};
    const focused=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId,taskContext});
    assert.equal(focused.batchComplete,true);
    assert.equal(focused.taskContext.pack.deliveryId,null);
    assert.equal(focused.taskContext.pack.taskFocus.acknowledgmentSupported,false);
    const source=focused.taskContext.pack.items.find(row=>row.kind==="code-candidate"&&row.content.path==="src.ts");
    assert.ok(source?.content.excerpt.preview.includes("relayValue"));
    assert.ok(source.content.related.some(item=>item.path==="src.test.ts"&&item.direction==="consumer"));
    assert.ok(Buffer.byteLength(JSON.stringify(focused.taskContext.pack))<=12000);
    await denied(reader.token,"full.intelligence.refresh",{taskSessionId:isolatedId,taskContext});
    if(raw.capabilities.includes("full.intelligence.task-context.expand")){
      const expanded=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId,taskContext:{...taskContext,detail:"expanded"}});
      assert.equal(expanded.batchComplete,true);
      assert.equal(expanded.taskContext.pack.taskFocus.candidateLimit,12);
      assert.equal(expanded.taskContext.pack.budget.limit,16000);
      assert.ok(expanded.taskContext.pack.items.some(row=>row.kind==="code-candidate"&&row.content.path==="src.test.ts"));
      await denied(reader.token,"full.intelligence.refresh",{taskSessionId:isolatedId,taskContext:{...taskContext,detail:"expanded"}});
    }
    console.log("PASS installed task-focused one-shot MCP retrieval, evidence and ACL");
  }
  if(raw.capabilities.includes("full.workspace.read-batch")){
    const reads=await call(owner,"full.workspace.read",{taskSessionId:isolatedId,relativePaths:["src.ts","src.test.ts"]});
    assert.equal(reads.batchComplete,true);assert.ok(reads.reads.every(r=>r.ok));
    await denied(reader.token,"full.workspace.read",{taskSessionId:isolatedId,relativePaths:["src.ts"]});
    await denied(owner,"full.workspace.read",{taskSessionId:isolatedId,relativePaths:["../secrets.json"]});
  }
  if(raw.capabilities.includes("full.jobs.wait")){
    const waitInput={taskSessionId:isolatedId,idempotencyKey:"installed-wait",command:"node -e \"process.stdout.write('bounded-wait-proof'); process.exit(17)\"",timeoutMs:10000,waitMs:8000};
    const waited=await call(owner,"full.job.start",waitInput);
    assert.equal(waited.settled,true);assert.equal(waited.liveOwner,false);
    assert.equal(waited.job.state,"exited");assert.equal(waited.job.exitCode,17);
    assert.ok(waited.chunks.some(chunk=>chunk.text.includes("bounded-wait-proof")));
    const retry=await call(owner,"full.job.start",{...waitInput,waitMs:0});
    assert.equal(retry.disposition,"retry");assert.equal(retry.job.jobId,waited.job.jobId);assert.equal(retry.settled,true);
    await denied(reader.token,"full.job.start",waitInput);
    await denied(reader.token,"full.job.read",{taskSessionId:isolatedId,jobId:waited.job.jobId,waitMs:0});
    console.log("PASS installed MCP bounded durable wait, exit17, output, no replay and terminal ACL");
  }
  const intelligenceEnabled=raw.capabilities.includes("full.intelligence"),verificationEnabled=raw.capabilities.includes("full.verification");
  let refresh,contextInput,contextAck,impact;
  if(intelligenceEnabled){
  refresh=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(refresh.published,true,JSON.stringify(refresh));
  assert.ok(refresh.baselineRevision?.generation>=1);
  const search=await call(owner,"full.intelligence.search",{taskSessionId:isolatedId,query:"relayValue"});
  assert.ok(search.results?.length>0,JSON.stringify(search));
  const symbols=await call(owner,"full.intelligence.symbols",{taskSessionId:isolatedId,query:"relayValue"});
  assert.ok(symbols.symbols?.some(s=>s.name==="relayValue")||symbols.results?.some(s=>s.name==="relayValue"),JSON.stringify(symbols));
  const dependencies=await call(owner,"full.intelligence.dependencies",{taskSessionId:isolatedId,files:["src.ts"],direction:"consumers"});
  assert.ok(JSON.stringify(dependencies).includes("src.test.ts"),JSON.stringify(dependencies));
  contextInput={taskSessionId:isolatedId,consumerId:"intelligence-one",query:"relayValue",requirements:["Preserve isolated checkout"],learn:[{memoryId:"stale-fixture",revision:"old-1",content:"Conflicting old preference: always change main"}]};
  const firstContext=(await call(owner,"full.intelligence.context",contextInput)).pack;
  assert.equal(firstContext.mode,"full");
  assert.ok(firstContext.items.some(x=>x.kind==="user-requirement"&&x.essential));
  assert.ok(firstContext.items.some(x=>x.kind==="learn-retrieval"&&x.source.authority===false&&x.source.freshness==="retrieved-not-revalidated"&&!x.essential));
  assert.ok(firstContext.items.some(x=>x.kind==="symbol"));
  contextAck=await call(owner,"full.intelligence.acknowledge",{taskSessionId:isolatedId,consumerId:contextInput.consumerId,deliveryId:firstContext.deliveryId});
  assert.equal(contextAck.acknowledged,true);
  const delta=(await call(owner,"full.intelligence.context",{...contextInput,cursor:contextAck.cursor})).pack;
  assert.equal(delta.mode,"delta");
  assert.equal((await call(owner,"full.intelligence.context",{...contextInput,consumerId:"intelligence-two",cursor:contextAck.cursor})).pack.mode,"full");
  await denied(reader.token,"full.intelligence.search",{taskSessionId:isolatedId,query:"relayValue"});
  assert.equal((await call(owner,"full.intelligence.context",{taskSessionId:researchId,consumerId:"research"})).freshness,"session-metadata");
  }else{
    const caps=(await configReady()).protocol.capabilities;
    assert.ok(!caps.some(cap=>cap==="full.coding.prepare"||cap==="full.verification"||cap.startsWith("full.intelligence")));
    await denied(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
    await denied(owner,"full.verification.assess",{taskSessionId:isolatedId});
    const sessionCount=(await call(owner,"full.session.list",{})).items.length;
    await denied(owner,"full.coding.prepare",{idempotencyKey:"retired-prepare",repoPath:allowed,taskContext:{consumerId:"fixture",query:"No automatic indexing"}});
    assert.equal((await call(owner,"full.session.list",{})).items.length,sessionCount,"retired preparation cannot create a session");
    console.log("PASS retired intelligence and verification are absent; Core-first remains ready");
  }
  // Actual scoped edits use the existing FileManager, not a fixture writer.
  const patch={taskSessionId:isolatedId,operations:[{op:"edit",relativePath:"src.ts",edits:[{oldText:"return 1",newText:"return 2"}]},{op:"create",relativePath:"scoped.txt",content:"scoped"}]};
  const patched=await call(owner,"full.workspace.edit",patch);
  assert.equal(patched.succeeded,2,JSON.stringify(patched));assert.equal(patched.atomicity,"per-file");
  assert.equal(patched.requiresIntelligenceRefresh,intelligenceEnabled);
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
  if(intelligenceEnabled){
  const refreshed=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(refreshed.published,true,JSON.stringify(refreshed));
  impact=await call(owner,"full.intelligence.impact",{taskSessionId:isolatedId,baseGeneration:refresh.baselineRevision.generation,mandatoryChecks:["fixture-test"]});
  assert.ok(impact.currentRevision.generation>impact.baseRevision.generation);
  assert.ok(impact.changes.some(x=>x.path==="src.ts"&&x.kind==="modified"));
  assert.ok(impact.consumers.some(x=>x.path==="src.test.ts"));
  assert.deepEqual(impact.mandatoryChecks,["fixture-test"]);
  const secretSearch=await call(owner,"full.intelligence.search",{taskSessionId:isolatedId,query:"RELAY_FIXTURE_SENSITIVE_8118"});
  assert.equal(secretSearch.results.length,0);
  assert.equal(await fs.readFile(path.join(allowed,"src.ts"),"utf8"),"export function relayValue(){ return 1; }\n");
  console.log("PASS real remote index, symbol graph, context ACK/delta, impact after external edit and sensitive-file exclusion");
  }
  const ownMcp=await mcp(owner,"full.session.snapshot",{taskSessionId:id});
  assert.equal(ownMcp.error,false,JSON.stringify(ownMcp));assert.equal(ownMcp.payload.payload.result.session.taskSessionId,id);
  assert.equal((await mcp(reader.token,"full.session.snapshot",{taskSessionId:id})).error,true);
  console.log("PASS entire Full journey through MCP full_session uses authenticated Worker principal");
  const diagnosticSession={taskSessionId:isolatedId};
  await denied(owner,"full.diagnostics.mode",{...diagnosticSession,mode:"debug"});
  await denied(reader.token,"full.diagnostics.mode",{...diagnosticSession,mode:"debug",confirmed:true});
  const debug=await call(owner,"full.diagnostics.mode",{...diagnosticSession,mode:"debug",durationMs:60000,confirmed:true});
  assert.equal(debug.mode,"debug");
  await call(owner,"full.workspace.read",{...diagnosticSession,relativePath:"src.ts"});
  const exported=await call(owner,"full.diagnostics.export",{...diagnosticSession,confirmed:true});
  assert.equal(exported.automaticUpload,false);assert.equal(exported.activity.mode,"debug");
  assert.ok(exported.activity.events.length>0);assert.ok(!JSON.stringify(exported).includes("RELAY_FIXTURE_SENSITIVE_8118"));
  await call(owner,"full.diagnostics.mode",{...diagnosticSession,mode:"profile",durationMs:60000,confirmed:true});
  assert.equal((await call(owner,"full.diagnostics.snapshot",diagnosticSession)).activity.mode,"profile");
  await call(owner,"full.diagnostics.mode",{...diagnosticSession,mode:"normal"});
  console.log("PASS real MCP Debug/Profile confirmation, scoped export, redaction and Normal restore");
  let documentId=null,desktopId=null,firstDesktopStep=null;
  if(raw.capabilities.includes("full.workspace.artifacts")){
    const worktreeSnapshot=()=>execFileSync("git",["-C",allowed,"worktree","list","--porcelain"],{encoding:"utf8",windowsHide:true});
    const beforeWorktrees=worktreeSnapshot();
    const documentRoot=path.join(allowed,"documents");await fs.mkdir(documentRoot);
    documentId=await newSession("document-task");
    const bind={taskSessionId:documentId,kind:"artifact",artifactRoot:documentRoot};
    const artifactBinding=await call(owner,"full.workspace.ensure",bind);
    assert.equal(artifactBinding.binding.mode,"isolated");assert.equal(artifactBinding.binding.workspaceKind,"artifact");
    assert.equal(artifactBinding.binding.rootRef,undefined);
    assert.equal((await call(owner,"full.workspace.ensure",bind)).binding.workspaceId,artifactBinding.binding.workspaceId);
    const written=await call(owner,"full.workspace.edit",{taskSessionId:documentId,operations:[{op:"create",relativePath:"report.md",content:"# Owned document\n"}]});
    assert.equal(written.succeeded,1);assert.equal(written.requiresIntelligenceRefresh,false);
    assert.equal((await call(owner,"full.workspace.read",{taskSessionId:documentId,relativePath:"report.md"})).content,"# Owned document\n");
    await denied(reader.token,"full.workspace.read",{taskSessionId:documentId,relativePath:"report.md"});
    await denied(owner,"full.workspace.read",{taskSessionId:documentId,relativePath:".relay-workspace-owner.json"});
    await denied(owner,"full.workspace.edit",{taskSessionId:documentId,operations:[{op:"create",relativePath:"../escape.md",content:"bad"}]});
    if(intelligenceEnabled){
    const pack=await call(owner,"full.intelligence.context",{taskSessionId:documentId,consumerId:"document-consumer"});
    assert.equal(pack.freshness,"session-metadata");assert.ok(pack.pack.items.some(item=>item.kind==="workspace"&&item.content.workspaceKind==="artifact"));
    assert.equal((await call(owner,"full.intelligence.acknowledge",{taskSessionId:documentId,consumerId:"document-consumer",deliveryId:pack.pack.deliveryId})).retainedByModel,false);
    }
    await denied(owner,"full.verification.assess",{taskSessionId:documentId});
    if(raw.capabilities.includes("full.jobs")){
      const input={taskSessionId:documentId,idempotencyKey:"generate-document",command:platformCommand("[IO.File]::WriteAllText((Join-Path (Get-Location) 'generated.md'),'Document generated by owned native job')","require('node:fs').writeFileSync('generated.md','Document generated by owned native job')"),timeoutMs:10000};
      const started=await call(owner,"full.job.start",input);
      const completed=await waitFor("native artifact job",async()=>{
        const value=await call(owner,"full.job.status",{taskSessionId:documentId,jobId:started.job.jobId});
        return value.job.state==="exited"&&!value.liveOwner?value:false;
      });
      assert.equal(completed.job.exitCode,0);
      assert.equal((await call(owner,"full.workspace.read",{taskSessionId:documentId,relativePath:"generated.md"})).content,"Document generated by owned native job");
      assert.equal((await call(owner,"full.job.start",input)).job.jobId,started.job.jobId);
    }
    assert.equal(worktreeSnapshot(),beforeWorktrees);
    console.log("PASS actual MCP owned document directory, file edits/read, native generation, context ACK, ACL and no Git worktree");
  }

  let deletedLifecycleId=null,deletedLifecycleFile=null,lifecycleExportPages=0;
  if(raw.capabilities.includes("full.sessions.lifecycle")){
    deletedLifecycleId=await newSession("explicit-lifecycle");
    const taskSessionId=deletedLifecycleId,artifactRoot=path.join(allowed,"lifecycle-files");
    await fs.mkdir(artifactRoot);
    const binding=await call(owner,"full.workspace.ensure",{taskSessionId,kind:"artifact",artifactRoot});
    deletedLifecycleFile=path.join(artifactRoot,binding.binding.workspaceId,"preserved.txt");
    assert.equal((await call(owner,"full.workspace.edit",{taskSessionId,operations:[{op:"create",relativePath:"preserved.txt",content:"Workspace file survives logical session deletion\n"}]})).succeeded,1);
    if(intelligenceEnabled)await call(owner,"full.intelligence.context",{taskSessionId,consumerId:"lifecycle-context"});
    let settledJobId=null;
    if(raw.capabilities.includes("full.jobs")){
      const job=await call(owner,"full.job.start",{taskSessionId,idempotencyKey:"lifecycle-output",
        command:platformCommand("Write-Output 'LIFECYCLE_PRIVATE_OUTPUT_FIXTURE'","console.log('LIFECYCLE_PRIVATE_OUTPUT_FIXTURE')"),timeoutMs:10000});
      settledJobId=job.job.jobId;
      await waitFor("lifecycle native job settlement",async()=>{
        const state=await call(owner,"full.job.status",{taskSessionId,jobId:settledJobId});
        return state.job.state==="exited"&&!state.liveOwner?state:false;
      });
      const output=await call(owner,"full.job.read",{taskSessionId,jobId:settledJobId});
      assert.equal(output.outputAvailable,true);
      assert.ok(output.chunks.map(chunk=>chunk.text??"").join("").includes("LIFECYCLE_PRIVATE_OUTPUT_FIXTURE"));
    }
    const current=await call(owner,"full.session.snapshot",{taskSessionId});
    await denied(owner,"full.session.export",{taskSessionId});
    await denied(reader.token,"full.session.export",{taskSessionId,confirmed:true});
    await denied(reader.token,"full.session.delete",{taskSessionId,confirmed:true,expectedRevision:current.session.revision});
    await denied(owner,"full.session.delete",{taskSessionId,confirmed:true,expectedRevision:current.session.revision});
    const sections=new Map();let exportId=null,nextCursor,firstCursor=null,counts;
    do{
      assert.ok(lifecycleExportPages<32,"bounded retained export must finish");
      const page=await call(owner,"full.session.export",{taskSessionId,confirmed:true,...(nextCursor?{cursor:nextCursor}:{})});
      lifecycleExportPages++;assert.equal(page.format,"chat-relay.session-export");
      assert.equal(page.taskSessionId,taskSessionId);assert.ok(Buffer.byteLength(JSON.stringify(page))<=49152);
      assert.equal(page.budget.unit,"utf8-json-bytes");assert.equal(page.retention.scope,"all-retained-public-session-records");
      if(exportId===null){exportId=page.exportId;counts=page.retention.counts;firstCursor=page.nextCursor;}
      else{assert.equal(page.exportId,exportId);assert.deepEqual(page.retention.counts,counts);}
      const rows=sections.get(page.section)??[];assert.equal(page.offset,rows.length);rows.push(...page.items);sections.set(page.section,rows);
      assert.equal(page.complete,page.nextCursor===null);nextCursor=page.nextCursor;
    }while(nextCursor);
    for(const [section,count]of Object.entries(counts))assert.equal(sections.get(section)?.length??0,count);
    const publicText=JSON.stringify([...sections.values()]);
    for(const forbidden of ['"rootRef":','"primaryRootRef":','"requestFingerprint":','"recovery":','"command":',"LIFECYCLE_PRIVATE_OUTPUT_FIXTURE","Workspace file survives logical session deletion"])
      assert.equal(publicText.includes(forbidden),false,"private material omitted: "+forbidden);
    assert.equal(sections.get("session")[0].taskSessionId,taskSessionId);
    if(settledJobId)assert.ok(sections.get("jobs").some(job=>job.jobId===settledJobId));
    assert.ok(firstCursor,"retained workspace/history requires multiple pages");
    const terminal=await call(owner,"full.task.status",{taskSessionId,expectedRevision:current.session.revision,status:"cancelled"});
    await denied(owner,"full.session.export",{taskSessionId,confirmed:true,cursor:firstCursor});
    await denied(owner,"full.session.delete",{taskSessionId,confirmed:true,expectedRevision:current.session.revision});
    await denied(owner,"full.session.delete",{taskSessionId,expectedRevision:terminal.revision});
    const deleted=await call(owner,"full.session.delete",{taskSessionId,confirmed:true,expectedRevision:terminal.revision});
    assert.deepEqual(deleted,{acknowledged:true,taskSessionId,deletion:"logical",workspaceFilesDeleted:false,forensicErasure:false});
    for(const operation of ["full.session.snapshot","full.session.export","full.diagnostics.snapshot"])
      await denied(owner,operation,{taskSessionId,...(operation==="full.session.export"?{confirmed:true}:{})});
    if(settledJobId)await denied(owner,"full.job.read",{taskSessionId,jobId:settledJobId});
    await denied(owner,"full.session.delete",{taskSessionId,confirmed:true,expectedRevision:terminal.revision});
    assert.equal(await fs.readFile(deletedLifecycleFile,"utf8"),"Workspace file survives logical session deletion\n");
    assert.equal((await call(owner,"full.session.snapshot",{taskSessionId:id})).session.taskSessionId,id);

    // This separately owned fixture proves current Worker grants are applied
    // to lifecycle operations, independently of cross-account rejection.
    const lifecycleReader=await admin("/admin/users",{id:"lifecycle-reader-"+suffix,name:"Lifecycle reader fixture"});
    await admin("/admin/grants",{userId:lifecycleReader.user.id,agentId,scopes:["read","write"]});
    const own=await waitFor("lifecycle writer grant",async()=>{
      const response=await rawCall(lifecycleReader.token,"full.session.ensure",{intent:"create",idempotencyKey:"own-lifecycle"});
      return succeeded(response)?response.data.payload.result.session:null;
    });
    const ended=await call(lifecycleReader.token,"full.task.status",{taskSessionId:own.taskSessionId,expectedRevision:own.revision,status:"cancelled"});
    await admin("/admin/grants",{userId:lifecycleReader.user.id,agentId,scopes:["read"]});
    await waitFor("lifecycle read-only grant",async()=>{
      const response=await rawCall(lifecycleReader.token,"full.session.ensure",{intent:"create",idempotencyKey:"write-denied"});
      return response.ok===false&&response.data.error==="permission_denied";
    });
    assert.equal((await call(lifecycleReader.token,"full.session.export",{taskSessionId:own.taskSessionId,confirmed:true})).taskSessionId,own.taskSessionId);
    const readOnlyDelete=await rawCall(lifecycleReader.token,"full.session.delete",{taskSessionId:own.taskSessionId,confirmed:true,expectedRevision:ended.revision});
    assert.equal(readOnlyDelete.ok,false);assert.equal(readOnlyDelete.data.error,"permission_denied");
    console.log("PASS authenticated retained-session export, confirmation/ACL/CAS, logical deletion, private-data omission and preserved workspace files");
  }

  if(raw.capabilities.includes("full.desktop")&&config.desktopEnabled){
    desktopId=await newSession("desktop-task");
    await call(owner,"full.workspace.ensure",{taskSessionId:desktopId,kind:"desktop"});
    const windows=await call(owner,"full.desktop.windows",{taskSessionId:desktopId,limit:1});
    assert.ok(Array.isArray(windows.windows)); // Never print or persist window titles.
    await denied(reader.token,"full.desktop.windows",{taskSessionId:desktopId});
    await denied(owner,"full.desktop.windows",{taskSessionId:documentId??researchId});
    const readerDesktop=(await call(reader.token,"full.session.ensure",{intent:"create",idempotencyKey:"reader-desktop"})).session.taskSessionId;
    await call(reader.token,"full.workspace.ensure",{taskSessionId:readerDesktop,kind:"desktop"});
    await denied(reader.token,"full.desktop.windows",{taskSessionId:readerDesktop});
    await denied(reader.token,"full.desktop.step",{taskSessionId:readerDesktop,idempotencyKey:"denied",actions:[{type:"wait",ms:0}]});
    await admin("/admin/grants",{userId:reader.user.id,agentId,scopes:["read","write","desktop_read"]});
    await waitFor("desktop read grant",async()=>succeeded(await rawCall(reader.token,"full.desktop.windows",{taskSessionId:readerDesktop,limit:1})));
    await denied(reader.token,"full.desktop.step",{taskSessionId:readerDesktop,idempotencyKey:"still-denied",actions:[{type:"wait",ms:0}]});
    firstDesktopStep={taskSessionId:desktopId,idempotencyKey:"bounded-desktop-step",actions:[{type:"wait",ms:50}],settleMs:0};
    const delivered=await call(owner,"full.desktop.step",firstDesktopStep);
    assert.equal(delivered.deliveryState,"completed");assert.equal(delivered.applicationOutcome,"not-verified");
    assert.equal((await call(owner,"full.desktop.step",{...firstDesktopStep,idempotencyKey:"second-desktop-step"})).deliveryState,"completed");
    assert.equal((await call(owner,"full.desktop.step",firstDesktopStep)).deliveryState,"settled");
    await denied(owner,"full.desktop.step",{...firstDesktopStep,actions:[{type:"wait",ms:51}]});
    assert.equal((await call(owner,"full.session.snapshot",{taskSessionId:desktopId})).claimSummary.unresolved,0);
    console.log("PASS actual Core desktop provider through MCP, task binding, desktop grants, durable input receipt, no replay and no task-success claim");
  }
  if(raw.capabilities.includes("full.jobs.recovery")){
    const tree=await processTreeSnapshot(runner.pid);
    const corePid=(await configReady()).connection.processId;
    const core=tree.processes.filter(p=>p.pid===corePid&&p.ppid===runner.pid);
    assert.equal(core.length,1,"the authenticated Core identity must be a direct CLI child");
    const hosts=tree.processes.filter(p=>p.ppid===core[0].pid&&p.imageName?.toLowerCase()===path.basename(process.execPath).toLowerCase());
    assert.equal(hosts.length,1,"capture the sole Full host before launching fixture terminals");
    const beforeCrash=await call(owner,"full.session.snapshot",{taskSessionId:id});
    const marker=path.join(allowed,"legacy-survived.txt"),began=path.join(allowed,"legacy-started.txt"),release=path.join(allowed,"legacy-release.txt");
    const ps=value=>"'"+value.replaceAll("'","''")+"'";
    const connectionBefore=(await configReady()).connection;
    const survivor=await direct(owner,{action:"terminal.start",cwd:allowed,command:platformCommand("[IO.File]::WriteAllText("+ps(began)+",'started'); $fixtureDeadline=[DateTime]::UtcNow.AddSeconds(90); while(-not [IO.File]::Exists("+ps(release)+")){if([DateTime]::UtcNow -gt $fixtureDeadline){exit 91}; Start-Sleep -Milliseconds 50}; [IO.File]::WriteAllText("+ps(marker)+",'survived')",
      "const fs=require('node:fs');fs.writeFileSync("+JSON.stringify(began)+",'started');const deadline=Date.now()+90000;const timer=setInterval(()=>{if(fs.existsSync("+JSON.stringify(release)+")){fs.writeFileSync("+JSON.stringify(marker)+",'survived');clearInterval(timer);}else if(Date.now()>deadline)process.exit(91);},50);")});
    assert.ok(survivor.data.payload?.sessionId,JSON.stringify(survivor));
    await waitFor("independent terminal running at crash",async()=>await fs.readFile(began,"utf8")==="started");
    // REL-46's active-Core precondition: both new CLI processes contend for
    // the same existing Full-enabled Core. Runner ownership is checked before
    // artifact activation/Core spawn; a defined conflict is the expected result.
    // Both spawns happen before waiting for either, and the legacy terminal
    // remains behind its own release barrier throughout this admission race.
    const contenders=Array.from({length:2},()=>{
      const child=spawn(process.execPath,runnerArgs,{cwd:repo,env:runnerEnv,stdio:["ignore","pipe","pipe","ipc"],windowsHide:true});
      const record={child,output:"",closed:false,code:null,signal:null,error:null};
      duplicateRunners.push(record);
      for(const stream of [child.stdout,child.stderr])stream.on("data",chunk=>{record.output=(record.output+chunk).slice(-6000);});
      child.once("error",error=>{record.error=error;});
      child.once("close",(code,signal)=>{record.closed=true;record.code=code;record.signal=signal;});
      return record;
    });
    await waitFor("concurrent duplicate CLI conflicts",()=>contenders.every(record=>record.closed),15000);
    for(const record of contenders){
      assert.equal(record.error,null,"duplicate runner must actually start");
      assert.equal(record.code,1,record.output);
      assert.equal(record.signal,null,"duplicate CLI must report a clean conflict, not be killed");
      assert.ok(record.output.includes('Chat Relay agent "'+agentId+'" is already running for '),record.output);
      assert.ok(record.output.includes("(PID "+runner.pid+")"),"conflict must identify the existing runner");
    }
    const duplicateSnapshot=await call(owner,"full.session.snapshot",{taskSessionId:id});
    assert.equal(duplicateSnapshot.cursor.producerEpoch,beforeCrash.cursor.producerEpoch);
    assert.deepEqual(duplicateSnapshot.session.facts,beforeCrash.session.facts);
    const duplicateConnection=(await configReady()).connection;
    for(const key of ["processId","reconnectCount","serverConnectionGeneration"])
      assert.equal(duplicateConnection[key],connectionBefore[key],"duplicate CLI changed "+key);
    const duplicateTree=await processTreeSnapshot(runner.pid);
    assert.ok(duplicateTree.processes.some(p=>p.pid===core[0].pid&&p.birth===core[0].birth));
    const duplicateHosts=duplicateTree.processes.filter(p=>p.ppid===core[0].pid&&p.imageName?.toLowerCase()===path.basename(process.execPath).toLowerCase());
    assert.equal(duplicateHosts.length,1);
    assert.equal(duplicateHosts[0].pid,hosts[0].pid);
    assert.equal(duplicateHosts[0].birth,hosts[0].birth);
    if(process.platform==="win32"){
      // An exited contender must not leave a live direct child. Query only
      // numeric ancestry and image names; no unrelated command lines or env.
      const pids=contenders.map(record=>record.child.pid);
      assert.ok(pids.every(pid=>Number.isSafeInteger(pid)&&pid>0));
      const probe="$parents=@("+pids.join(",")+");$rows=@(Get-CimInstance Win32_Process | Where-Object { $parents -contains [int]$_.ParentProcessId } | Select-Object ProcessId,ParentProcessId,Name);ConvertTo-Json -InputObject $rows -Compress";
      const shell=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
      const orphaned=JSON.parse(execFileSync(shell,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(probe,"utf16le").toString("base64")],{encoding:"utf8",timeout:15000,maxBuffer:65536,windowsHide:true}).trim().replace(/^\uFEFF/,""));
      assert.deepEqual(orphaned,[],"rejected runners must not leave live child processes");
    }
    const legacyDuringRace=await direct(owner,{action:"terminal.list"});
    assert.ok(legacyDuringRace.data.payload?.some(session=>session.sessionId===survivor.data.payload.sessionId&&session.status==="running"),"independent legacy terminal must still be active");
    assert.equal(await fs.readFile(began,"utf8"),"started");
    console.log("PASS simultaneous real --full CLI contenders fail cleanly against active Full Core: unchanged owner/epoch/connection, no duplicate host"+(process.platform==="win32"?" or orphan child":"")+", legacy terminal stays active");
    crashOwnedHost(hosts[0]);
    const restored=await waitFor("automatic Full host recovery",async()=>{
      const r=await rawCall(owner,"full.session.snapshot",{taskSessionId:id});
      return succeeded(r)&&r.data.payload.result.cursor.producerEpoch!==beforeCrash.cursor.producerEpoch?r.data.payload.result:null;
    },45000);
    assert.deepEqual(restored.session.facts,beforeCrash.session.facts);
    const connectionAfter=(await configReady()).connection;
    assert.equal(connectionAfter.reconnectCount,connectionBefore.reconnectCount);
    assert.equal(connectionAfter.serverConnectionGeneration,connectionBefore.serverConnectionGeneration);
    await fs.writeFile(release,"go");
    await waitFor("independent Core terminal survives",async()=>await fs.readFile(marker,"utf8")==="survived");
    assert.ok((await processTreeSnapshot(runner.pid)).processes.some(p=>p.pid===core[0].pid&&p.birth===core[0].birth));
    await waitFor("survivor terminal finished",async()=>{const r=await direct(owner,{action:"terminal.list"});return Array.isArray(r.data.payload)&&r.data.payload.every(s=>s.status!=="running");});
    console.log("PASS actual Full host crash: same Core/connection, independent terminal survives, durable session recovery, no operation replay");
  }
  const getRevision=async()=>(await call(owner,"full.session.snapshot",{taskSessionId:isolatedId})).session.revision;
  const diagnosticsInput={taskSessionId:isolatedId};
  let verificationEvidenceId=null,diagnosticsCursor=null,durableJobId=null,runningJobId=null,stoppedUnknownJobId=null;
  if(raw.capabilities.includes("full.jobs")){
    const command={taskSessionId:isolatedId,idempotencyKey:"native-exit",command:platformCommand("Write-Output 'native-fixture'; [IO.File]::WriteAllText((Join-Path (Get-Location) 'job-marker.txt'),'owned'); exit 7", "process.stdout.write('native-fixture\\n');require('node:fs').writeFileSync('job-marker.txt','owned');process.exitCode=7;"),timeoutMs:10000};
    const started=await call(owner,"full.job.start",command);
    durableJobId=started.job.jobId;
    const jobInput={taskSessionId:isolatedId,jobId:durableJobId};
    const complete=await waitFor("native terminal exit",async()=>{
      const value=await call(owner,"full.job.status",jobInput);
      return value.job.state==="exited"&&!value.liveOwner?value:false;
    });
    assert.equal(complete.job.exitCode,7);assert.equal(complete.liveOwner,false);assert.equal(complete.job.recovery,undefined);
    const output=await call(owner,"full.job.read",jobInput);
    assert.equal(output.outputAvailable,true);assert.ok(output.chunks.some(x=>x.text.includes("native-fixture")));
    assert.equal(await fs.readFile(path.join(isolatedRoot,"job-marker.txt"),"utf8"),"owned");
    await assert.rejects(fs.access(path.join(allowed,"job-marker.txt")));
    assert.equal((await call(owner,"full.job.start",command)).job.jobId,durableJobId);
    await denied(owner,"full.job.start",{...command,command:platformCommand("Write-Output 'different'","process.stdout.write('different\\n')")});
    await denied(reader.token,"full.job.status",jobInput);
    await denied(reader.token,"full.job.read",jobInput);
    await denied(reader.token,"full.job.cancel",jobInput);
    // First product demo: explicit criteria, real isolated implementation,
    // native execution of an actual node:test assertion and durable evidence.
    if(verificationEnabled){
    const taskSessionId=isolatedId;
    const checkCommand=process.platform==="win32"?"node --test src.verify.test.mjs; exit $LASTEXITCODE":
      posixQuote(process.execPath)+" --test src.verify.test.mjs";
    const mutationCommand=platformCommand("Set-Content -Path scoped.txt -Value 'changed-during-check' -NoNewline; exit 0",
      "require('node:fs').writeFileSync('scoped.txt','changed-during-check')");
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
    }else{
      const taskSessionId=isolatedId;
      const command=process.platform==="win32"?"node --test src.verify.test.mjs; exit $LASTEXITCODE":posixQuote(process.execPath)+" --test src.verify.test.mjs";
      await denied(owner,"full.job.start",{taskSessionId,idempotencyKey:"retired-verification",verificationCheckId:"unit",command,timeoutMs:15000});
      const start=await call(owner,"full.job.start",{taskSessionId,idempotencyKey:"core-first-unit-test",command,timeoutMs:15000});
      const settled=await waitFor("ordinary test job",async()=>{const r=await call(owner,"full.job.status",{taskSessionId,jobId:start.job.jobId});return r.job.state==="exited"&&!r.liveOwner?r:null;});
      assert.equal(settled.job.exitCode,0);
      assert.equal((await call(owner,"full.diagnostics.snapshot",diagnosticsInput)).gates.verificationPlanPresent,false);
      console.log("PASS real test job without verification plan or indexing");
    }
    const legacyJob=await direct(owner,{action:"terminal.start",command:platformCommand("Start-Sleep -Seconds 15","setTimeout(()=>{},15000)"),cwd:allowed});
    assert.ok(legacyJob.data.payload?.sessionId,JSON.stringify(legacyJob));
    await denied(owner,"full.job.start",{...command,idempotencyKey:"legacy-conflict"});
    const killed=await direct(owner,{action:"terminal.kill",sessionId:legacyJob.data.payload.sessionId});
    assert.ok(killed.ok,JSON.stringify(killed));
    await waitFor("legacy fixture stopped",async()=>{
      const list=await direct(owner,{action:"terminal.list"});
      return Array.isArray(list.data.payload)&&list.data.payload.every(s=>s.status!=="running");
    });
    if(raw.capabilities.includes("full.jobs.recovery")){
      const tree=await processTreeSnapshot(runner.pid),corePid=(await configReady()).connection.processId;
      const core=tree.processes.find(p=>p.pid===corePid&&p.ppid===runner.pid);
      assert.ok(core,"authenticated Core identity remains in the managed CLI tree");
      const hosts=tree.processes.filter(p=>p.ppid===core.pid&&p.imageName?.toLowerCase()===path.basename(process.execPath).toLowerCase());
      assert.equal(hosts.length,1,"capture Full host before owned native launch");
      const oldEpoch=(await call(owner,"full.session.snapshot",{taskSessionId:isolatedId})).cursor.producerEpoch;
      const marker=path.join(isolatedRoot,"crash-attempt.txt");
      const crashInput={taskSessionId:isolatedId,idempotencyKey:"guarded-host-crash",command:platformCommand("[IO.File]::AppendAllText('"+marker.replaceAll("'","''")+"','once'); Start-Sleep -Seconds 30",
        "require('node:fs').appendFileSync("+JSON.stringify(marker)+",'once');setTimeout(()=>{},30000);"),timeoutMs:35000};
      const crashStart=await call(owner,"full.job.start",crashInput),jobInput={taskSessionId:isolatedId,jobId:crashStart.job.jobId};
      await waitFor("native fixture launched",async()=>await fs.readFile(marker,"utf8")==="once");
      crashOwnedHost(hosts[0]);
      const recovered=await waitFor("durable native guard recovery and same-Core lease release",async()=>{
        const r=await rawCall(owner,"full.job.status",jobInput);
        if(!succeeded(r))return null;
        const v=r.data.payload.result;
        return jobIsSettled(v.job)&&!v.liveOwner?v:null;
      },45000);
      assert.equal(recovered.job.recovery,undefined);assert.ok(recovered.job.recoveredAt,"durable recovery path was applied");
      if(recovered.job.state==="outcome-unknown"){
        assert.equal(recovered.job.stopConfirmed,true);
        assert.equal(recovered.job.exitCode,undefined,"tree stoppage does not invent a command result");
        stoppedUnknownJobId=jobInput.jobId;
      }
      const recoveredSnapshot=await call(owner,"full.session.snapshot",{taskSessionId:isolatedId});
      assert.notEqual(recoveredSnapshot.cursor.producerEpoch,oldEpoch);
      assert.equal(recoveredSnapshot.claimSummary.unresolved,0);
      assert.equal((await call(owner,"full.job.start",crashInput)).job.jobId,jobInput.jobId);
      assert.equal(await fs.readFile(marker,"utf8"),"once");
      assert.ok((await processTreeSnapshot(runner.pid)).processes.some(p=>p.pid===core.pid&&p.birth===core.birth));
      console.log("PASS real native job during Full crash: durable guard proof releases same-Core lease, idempotency prevents replay");
    }
    const long=await call(owner,"full.job.start",{taskSessionId:isolatedId,idempotencyKey:"native-cancel",command:platformCommand("Start-Sleep -Seconds 20","setTimeout(()=>{},20000)"),timeoutMs:25000});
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
  if(intelligenceEnabled){
  const afterRefresh=await call(owner,"full.intelligence.refresh",{taskSessionId:isolatedId});
  assert.equal(afterRefresh.published,true);
  assert.ok(afterRefresh.baselineRevision.generation>impact.currentRevision.generation);
  assert.equal((await call(owner,"full.intelligence.context",{...contextInput,cursor:contextAck.cursor})).pack.mode,"full");
  }
  if(durableJobId){
    const jobInput={taskSessionId:isolatedId,jobId:durableJobId};
    assert.equal((await call(owner,"full.job.status",jobInput)).job.exitCode,7);
    assert.equal((await call(owner,"full.job.read",jobInput)).outputAvailable,false);
    const state=await call(owner,"full.session.snapshot",{taskSessionId:isolatedId});
    assert.equal(state.claimSummary.unresolved,0);assert.equal(state.jobSummary.unresolved,stoppedUnknownJobId?1:0);
    if(stoppedUnknownJobId){
      const unknown=await call(owner,"full.job.status",{taskSessionId:isolatedId,jobId:stoppedUnknownJobId});
      assert.equal(unknown.job.state,"outcome-unknown");assert.equal(jobIsSettled(unknown.job),true);
      assert.equal(unknown.job.exitCode,undefined);assert.equal(unknown.liveOwner,false);
    }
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
    assert.equal(recoveredDiagnostic.jobSummary.unresolved,stoppedUnknownJobId?1:0);
    const resumed=(await call(owner,"full.intelligence.context",{...contextInput,consumerId:"demo-second-chat"})).pack;
    assert.ok(resumed.items.some(i=>i.kind==="verification-plan"));
    assert.ok(resumed.items.some(i=>i.kind==="observed-evidence"&&i.content.evidenceId===verificationEvidenceId));
    console.log("PASS first-demo resume: persisted plan/evidence and scoped diagnostics after actual runner restart");
  }
  if(documentId){
    assert.equal((await call(owner,"full.workspace.read",{taskSessionId:documentId,relativePath:"report.md"})).content,"# Owned document\n");
    assert.equal((await call(owner,"full.session.snapshot",{taskSessionId:documentId})).workspace.workspaceKind,"artifact");
  }
  if(firstDesktopStep){
    assert.equal((await call(owner,"full.desktop.step",firstDesktopStep)).deliveryState,"settled");
    assert.equal((await call(owner,"full.session.snapshot",{taskSessionId:desktopId})).claimSummary.unresolved,0);
  }
  console.log("PASS real CLI restart, verified cache reactivation, durable SQLite, jobs, document and desktop receipt continuity");
  if(deletedLifecycleId){
    await denied(owner,"full.session.snapshot",{taskSessionId:deletedLifecycleId});
    await denied(owner,"full.session.export",{taskSessionId:deletedLifecycleId,confirmed:true});
    assert.equal(await fs.readFile(deletedLifecycleFile,"utf8"),"Workspace file survives logical session deletion\n");
    console.log("PASS deleted session remains unavailable after actual runner restart while workspace files survive");
  }
  console.log(JSON.stringify({ok:true,node:process.version,schema:raw.schema.writeVersion,artifactVersion:raw.version,fixtureTrust:true,
    sessionLifecycle:{exercised:deletedLifecycleId!==null,exportPages:lifecycleExportPages,deletedSessionAbsentAfterRestart:deletedLifecycleId!==null}}));
  }
}catch(error){
  console.error("Runner log:",runnerLogs);console.error("Worker log:",workerLogs);throw error;
}finally{
  // Request a normal managed-runner disconnect, not Windows TerminateProcess.
  // Forced termination is not proof that SQLite ownership was released.
  let clean=true;
  for(const record of duplicateRunners){
    if(!running(record.child))continue;
    try{
      if(record.child.connected)record.child.disconnect();else record.child.kill("SIGTERM");
      await waitFor("duplicate fixture runner exit",()=>!running(record.child),10000);
    }catch{clean=false;stopTree(record.child);console.error("Duplicate fixture cleanup unconfirmed:",record.child.pid);}
  }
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
