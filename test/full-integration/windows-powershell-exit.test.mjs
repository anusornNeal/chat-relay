import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {createNativeJobProvider} from "../../agent/full-native-job.mjs";
import {powerShellStdinEnvelope} from "../../agent/windows-powershell.mjs";

const windows=process.platform==="win32";
let root,provider;
before(async()=>{
  if(!windows)return;
  root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-powershell-exit-")));
  const artifactRoot=path.join(root,"artifact"),native=path.join(artifactRoot,"native");
  const helper=path.join(native,"relay-full-job.exe");
  await fs.mkdir(native,{recursive:true});
  execFileSync("rustc",["--edition=2021","-C","opt-level=s","-C","panic=abort",fileURLToPath(new URL("../../packages/full-runtime/src/resources/windows-job.rs",import.meta.url)),"-o",helper],{timeout:120000,windowsHide:true});
  provider=await createNativeJobProvider({artifact:{executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),capabilities:["full.jobs"]}});
  assert.ok(provider,"Windows native job provider must be available");
});
after(async()=>{if(root)await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});});

test("PowerShell envelope classifies only the final native command for exit propagation",()=>{
  const script=powerShellStdinEnvelope('node -e "process.exit(17)"');
  assert.match(script,/\.Ast\.EndBlock\.Statements/);
  assert.match(script,/CommandTypes\]::Application/);
  assert.match(script,/exit \$LASTEXITCODE/);
  assert.ok(!script.includes("-EncodedCommand"));
});

test("native exit codes and PowerShell command semantics are preserved",{skip:!windows,timeout:60000},async t=>{
  const cwd=path.join(root,"workspace");await fs.mkdir(cwd);
  const passing=path.join(cwd,"passing.test.mjs"),failing=path.join(cwd,"failing.test.mjs");
  await fs.writeFile(passing,'import test from "node:test"; test("pass",()=>{});');
  await fs.writeFile(failing,'import test from "node:test"; import assert from "node:assert/strict"; test("fail",()=>assert.equal(1,2));');
  const quote=value=>"'"+String(value).replace(/'/g,"''")+"'";
  const cases=[
    {name:"native success",command:'node -e "process.exit(0)"',expected:0},
    {name:"native failure",command:'node -e "process.exit(17)"',expected:17},
    {name:"native failure followed by successful cmdlet",command:'node -e "process.exit(19)"; Write-Output "completed"',expected:0},
    {name:"native failure piped into successful cmdlet",command:'node -e "process.exit(19)" | Out-String',expected:0},
    {name:"explicit exit remains authoritative",command:'node -e "process.exit(23)"; exit $LASTEXITCODE',expected:23},
    {name:"PowerShell cmdlet success",command:'Write-Output "completed"',expected:0},
    {name:"PowerShell terminating error",command:"throw 'intentional'",expected:1},
    {name:"missing final command",command:'__relay_missing_native_command__',expected:1},
    {name:"environment-variable call operator",command:'& $env:ComSpec /d /c exit 37',expected:37},
    {name:"Node test runner pass",command:"node --test "+quote(passing),expected:0},
    {name:"Node test runner failure",command:"node --test "+quote(failing),expected:1},
    {name:"native call operator literal path",command:"& "+quote(process.execPath)+' -e "process.exit(29)"',expected:29},
    {name:"native call operator variable path",command:"$relayNode = "+quote(process.execPath)+'; & $relayNode -e "process.exit(31)"',expected:31},
    {name:"native command alias",command:'Set-Alias relayNode node; relayNode -e "process.exit(41)"',expected:41}
  ];
  // Node's test runner marks child processes as nested and makes a child
  // "node --test" skip its files with exit 0. The provider must see a
  // production-like environment rather than the test harness marker.
  const testContext=process.env.NODE_TEST_CONTEXT;delete process.env.NODE_TEST_CONTEXT;
  try{
    for(const item of cases){
      const job=await provider.launch(item.command,cwd,12000);let completed=false;
      try{
        await job.ready;const result=await job.completion;completed=true;
        assert.equal(result.treeStopped,true,item.name+": "+JSON.stringify(result));
        assert.equal(result.reason,"exited",item.name);
        assert.equal(result.exitCode,item.expected,item.name+": "+JSON.stringify(job.read().chunks));
        t.diagnostic(JSON.stringify({case:item.name,exitCode:result.exitCode,expected:item.expected,treeStopped:true}));
      }finally{if(!completed){job.force();await job.completion;}}
    }
  }finally{if(testContext===undefined)delete process.env.NODE_TEST_CONTEXT;else process.env.NODE_TEST_CONTEXT=testContext;}
});
