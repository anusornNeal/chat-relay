import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import {TerminalManager} from "../agent/terminal-manager.mjs";

const windows=process.platform==="win32";
const text="\u0e17\u0e14\u0e25\u0e2d\u0e07 \u{1f680} 'single' \"double\" \x60literal $()\nsecond line";
const quote=value=>"'"+String(value).replace(/'/g,"''")+"'";
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function bounded(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}
  finally{clearTimeout(timer);}
}
async function waitFor(read,label,timeoutMs=10000){
  const until=performance.now()+timeoutMs;
  while(performance.now()<until){const result=await read();if(result)return result;await pause(25);}
  throw Error("unicode_fixture_timeout:"+label);
}
async function jsonFile(file){
  try{return JSON.parse(await fs.readFile(file,"utf8"));}catch(error){if(error.code==="ENOENT"||error instanceof SyntaxError)return null;throw error;}
}
async function fixture(t){
  const base=await fs.mkdtemp(path.join(os.tmpdir(),"relay-unicode-"));
  const cwd=path.join(base,"\u0e17 \u{1f680} 'workspace'");
  await fs.mkdir(cwd);
  const managers=[];
  t.after(async()=>{
    const cleanup=await Promise.allSettled(managers.map(async manager=>{
      // Completed sessions intentionally release their ChildProcess reference.
      const children=new Set([...manager.sessions.values()].map(session=>session.process).filter(Boolean));
      for(const worker of manager.fastExecPool?.workers??[])if(worker.child)children.add(worker.child);
      const closing=[...children].filter(child=>child.exitCode===null&&child.signalCode===null).map(child=>once(child,"close"));
      try{
        for(const session of manager.list())if(session.status==="running")await manager.kill(session.sessionId);
      }finally{
        await bounded(Promise.all([manager.close(),...closing]),15000,"terminal_fixture_cleanup_timeout");
      }
    }));
    try{await fs.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
    catch(reason){cleanup.push({status:"rejected",reason});}
    const errors=cleanup.filter(result=>result.status==="rejected").map(result=>result.reason);
    if(errors.length)throw new AggregateError(errors,"Unicode fixture cleanup failed");
  });
  return {base,cwd,manager(options={}){const manager=new TerminalManager(options);managers.push(manager);return manager;}};
}
function streamText(page,stream){return page.chunks.filter(row=>row.stream===stream).map(row=>row.text).join("");}

test("Windows complete commands preserve Unicode cwd, scope, reuse, native stdin and exit markers",{skip:!windows,timeout:60000},async t=>{
  const f=await fixture(t),echo=path.join(f.cwd,"\u0e17 'echo'.mjs"),failure=path.join(f.cwd,"return17.mjs");
  await fs.writeFile(echo,"let text='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>text+=part);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({text,cwd:process.cwd(),shellPid:Number(process.argv[2])})));","utf8");
  await fs.writeFile(failure,"process.exitCode=17;","utf8");
  for(const fastExec of [true,false]){
    const manager=f.manager({fastExec,fastExecPoolSize:1});
    const command="$unicodeValue="+quote(text)+"; $result=$unicodeValue | & "+quote(process.execPath)+" "+quote(echo)+" ([string]$PID); [Console]::Out.Write($result); [Console]::Error.Write($unicodeValue)";
    const result=await manager.exec(command,f.cwd,15000);
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.execMode,fastExec?"persistent-shell":"isolated");
    const record=JSON.parse(result.stdout.trim());
    assert.equal(record.text,text+"\r\n","native child receives the exact UTF-8 pipeline text");
    assert.equal(await fs.realpath(record.cwd),await fs.realpath(f.cwd));
    assert.equal(result.stderr,text);
    const scriptGrammar="using namespace System.Text\nparam([string]$value = "+quote(text)+")\n[Console]::Out.Write([StringBuilder]::new($value).ToString())";
    const grammar=await manager.exec(scriptGrammar,f.cwd,10000);
    assert.equal(grammar.ok,true,JSON.stringify(grammar));
    assert.equal(grammar.stdout,text,"bootstrap must not precede user param()/using in the same parsed script");
    const maxText="max-4000 \u0e17 \u{1f680}",prefix="[Console]::Out.Write("+quote(maxText)+")\n#";
    const maxCommand=prefix+"x".repeat(4000-prefix.length);
    assert.equal(maxCommand.length,4000);
    const maximum=await manager.exec(maxCommand,f.cwd,10000);
    assert.equal(maximum.ok,true,JSON.stringify(maximum));
    assert.equal(maximum.stdout,maxText,"the existing 4000-code-unit command limit must still execute");
    const second=await manager.exec("[Console]::Out.Write((@{pid=$PID; cwd=(Get-Location).Path; leaked=[bool](Get-Variable unicodeValue -ErrorAction SilentlyContinue)} | ConvertTo-Json -Compress))",f.base,10000);
    assert.equal(second.ok,true,JSON.stringify(second));
    const reused=JSON.parse(second.stdout.trim());
    assert.equal(reused.leaked,false,"per-command variables must not escape their original scope");
    assert.equal(await fs.realpath(reused.cwd),await fs.realpath(f.base));
    if(fastExec)assert.equal(reused.pid,record.shellPid,"the same persistent worker handled both requests");
    const failed=await manager.exec("Get-Item -LiteralPath "+quote(path.join(f.cwd,"missing"))+" -ErrorAction Stop",f.cwd,10000);
    assert.equal(failed.ok,false);
    assert.notEqual(failed.exitCode,0);
    assert.ok(failed.stderr.includes("\u0e17"),"Unicode error details must remain readable text");
    assert.doesNotMatch(failed.stderr,/#< CLIXML|<Objs Version=/,"startup must preserve readable errors without switching to XML");
    const exit=await manager.exec(fastExec?"& "+quote(process.execPath)+" "+quote(failure):"exit 17",f.cwd,10000);
    assert.equal(exit.exitCode,17,"native return code / explicit isolated exit must survive the wrapper");
    const after=await manager.exec("[Console]::Out.Write("+quote(text)+")",f.cwd,10000);
    assert.equal(after.ok,true,JSON.stringify(after));
    assert.equal(after.stdout,text,"failure and exit markers must not contaminate the next request");
  }
  const batches=f.manager({fastExec:false});
  const batch=batches.batchStart([
    "[Console]::Out.Write("+quote(text)+")",
    "[Console]::Error.Write("+quote(text)+")"
  ],{cwd:f.cwd,concurrency:1,timeoutMs:10000});
  await waitFor(()=>{const status=batches.batchStatus(batch.batchId);return status.endedAt&&status;},"unicode batch",20000);
  const output=batches.batchRead(batch.batchId);
  assert.equal(output.jobs[0].stdout,text);
  assert.equal(output.jobs[1].stderr,text);
  t.diagnostic(JSON.stringify({unicodeCwd:true,persistentReuse:true,scopeIsolation:true,pipelineUtf8:true,batchUtf8:true}));
});

test("Windows interactive startup preserves immediate partial Unicode commands and arbitrary running-child stdin",{skip:!windows,timeout:45000},async t=>{
  const f=await fixture(t),manager=f.manager({fastExec:false});
  const initial=path.join(f.cwd,"initial.json"),state=path.join(f.cwd,"state.json");
  const output=path.join(f.cwd,"child.json"),ready=path.join(f.cwd,"child.ready"),child=path.join(f.cwd,"stdin-child.mjs");
  const terminator="\n__RELAY_UNICODE_CHILD_DONE__\n";
  await fs.writeFile(child,"import fs from 'node:fs';let text='';const end='\\n__RELAY_UNICODE_CHILD_DONE__\\n';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>{text+=part;const at=text.indexOf(end);if(at<0)return;fs.writeFileSync(process.argv[2],JSON.stringify({text:text.slice(0,at),cwd:process.cwd()}),'utf8');process.exit(0);});fs.writeFileSync(process.argv[3],'ready');","utf8");
  const shell=manager.startShell(f.cwd);
  const waitInteractive=async(read,label)=>{
    try{return await waitFor(read,label);}
    catch(error){t.diagnostic(JSON.stringify({phase:label,terminal:manager.read(shell.sessionId,0,4096)}));throw error;}
  };
  // Both writes can reach the pipe before PowerShell starts. They are fragments,
  // not independently executable scripts, and must remain raw stdin. Native
  // PowerShell's multiline prompt requires an empty line to submit the block.
  const split=text.indexOf("\n");
  manager.write(shell.sessionId,"$unicodeSession = @'\n"+text.slice(0,split),false);
  manager.write(shell.sessionId,text.slice(split)+"\n'@\n\n[IO.File]::WriteAllText("+quote(initial)+", (@{text=$unicodeSession; pid=$PID; cwd=(Get-Location).Path} | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))\n",false);
  const first=await waitInteractive(()=>jsonFile(initial),"initial interactive Unicode");
  assert.equal(first.text.replace(/\r\n/g,"\n"),text);
  assert.equal(first.pid,shell.pid);
  assert.equal(await fs.realpath(first.cwd),await fs.realpath(f.cwd));
  manager.write(shell.sessionId,"& "+quote(process.execPath)+" "+quote(child)+" "+quote(output)+" "+quote(ready));
  await waitInteractive(async()=>{try{await fs.access(ready);return true;}catch(error){if(error.code==="ENOENT")return false;throw error;}},"native child readiness");
  const literal=text+"\n$(throw 'must stay data')\n";
  manager.write(shell.sessionId,literal+terminator,false);
  const read=await waitInteractive(()=>jsonFile(output),"raw native stdin");
  assert.equal(read.text,literal,"write() must not evaluate or base64-wrap child stdin");
  assert.equal(await fs.realpath(read.cwd),await fs.realpath(f.cwd));
  manager.write(shell.sessionId,"[IO.File]::WriteAllText("+quote(state)+", (@{text=$unicodeSession; pid=$PID; cwd=(Get-Location).Path} | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))");
  const last=await waitInteractive(()=>jsonFile(state),"interactive state after child");
  assert.deepEqual(last,first,"native child completion must preserve shell state and cwd");
  const closed=once(manager.sessions.get(shell.sessionId).process,"close");
  manager.write(shell.sessionId,"exit 0");
  assert.equal((await closed)[0],0);
  t.diagnostic(JSON.stringify({immediateUnicodeInput:true,partialMultiline:true,rawChildStdin:true,shellStatePreserved:true}));
});

test("Windows session output decodes actual multibyte characters split across pipe writes",{skip:!windows,timeout:15000},async t=>{
  const f=await fixture(t),manager=f.manager({fastExec:false});
  const expected="\u0e17\u{1f680}";
  const bytes=Array.from(Buffer.from(expected,"utf8")).join(",");
  const command="$bytes=[byte[]]("+bytes+"); $out=[Console]::OpenStandardOutput(); $err=[Console]::OpenStandardError(); for($i=0;$i -lt $bytes.Length;$i++){ $out.Write($bytes,$i,1); $out.Flush(); $err.Write($bytes,$i,1); $err.Flush(); Start-Sleep -Milliseconds 80 }";
  const session=manager.start(command,f.cwd);
  const child=manager.sessions.get(session.sessionId).process;
  assert.equal((await once(child,"close"))[0],0);
  const result=manager.read(session.sessionId);
  assert.equal(streamText(result,"stdout"),expected);
  assert.equal(streamText(result,"stderr"),expected);
  t.diagnostic(JSON.stringify({actualSeparatedByteWrites:Buffer.byteLength(expected),stdoutUtf8:true,stderrUtf8:true}));
});
