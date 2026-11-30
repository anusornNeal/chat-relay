import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {launchNativeJob} from "../../agent/full-native-job.mjs";
const windows=process.platform==="win32";
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let root,helper;
before(async()=>{
  if(!windows)return;
  root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-native-job-"));
  helper=path.join(root,"job.exe");
  execFileSync("rustc",["--edition=2021","-C","opt-level=s","-C","panic=abort",fileURLToPath(new URL("../../packages/full-runtime/src/resources/windows-job.rs",import.meta.url)),"-o",helper],{timeout:120000,windowsHide:true});
});
after(async()=>{if(root)await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});});
const launch=(script,args=[],timeoutMs=10000)=>launchNativeJob(helper,process.execPath,["--eval",script,...args],{cwd:root,timeoutMs});
async function exists(file){try{await fs.access(file);return true;}catch{return false;}}
async function waitFor(fn,ms=5000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await pause(40);}throw Error("fixture timed out");}

test("native job proves tree empty and preserves output, argv and root exit code",{skip:!windows},async()=>{
  const argument='quoted " Unicode 日本語 \\';
  const p=launch("process.stdout.write(process.argv[1]);process.stderr.write('stderr');process.exitCode=17;",[argument]);
  const identity=await p.ready;
  const final=await p.completion;
  assert.equal(final.treeStopped,true,JSON.stringify(final));assert.equal(final.exitCode,17);
  assert.deepEqual(final.identity,identity);assert.equal(identity.scheme,"windows-filetime");
  const rows=p.read().chunks;
  assert.equal(rows.filter(x=>x.stream==="stdout").map(x=>x.text).join(""),argument);
  assert.equal(rows.filter(x=>x.stream==="stderr").map(x=>x.text).join(""),"stderr");
});

test("root exit does not release a job while a detached descendant is alive",{skip:!windows},async()=>{
  const marker=path.join(root,"normal-child.txt");
  const descendant="setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'complete'),650)";
  const parent="require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()";
  const p=launch(parent,[descendant,marker]);
  await p.ready;
  assert.equal((await p.completion).treeStopped,true);
  assert.equal(await fs.readFile(marker,"utf8"),"complete");
});

test("cancel and deadline kill descendants before native stop proof",{skip:!windows},async()=>{
  const descendant="const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),50)";
  const parent="require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()";
  for(const mode of ["cancelled","timed-out"]){
    const marker=path.join(root,mode+".txt");
    const p=launch(parent,[descendant,marker],mode==="timed-out"?1400:10000);
    await p.ready;await waitFor(()=>exists(marker));
    if(mode==="cancelled")p.cancel();
    const final=await p.completion;
    assert.equal(final.treeStopped,true,JSON.stringify(final));assert.equal(final.reason,mode);
    const size=(await fs.stat(marker)).size;await pause(250);assert.equal((await fs.stat(marker)).size,size);
  }
});

test("native output cannot impersonate stop proof and retention is bounded",{skip:!windows},async()=>{
  const p=launch("process.stdout.write(Buffer.from([6,0,0,0,70,0,0,0,0,0]));process.stdout.write('z'.repeat(350000));process.exitCode=9");
  const result=await p.completion;
  assert.equal(result.treeStopped,true);assert.equal(result.exitCode,9);
  const page=p.read(0);assert.equal(page.truncated,true);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<60000);
});
