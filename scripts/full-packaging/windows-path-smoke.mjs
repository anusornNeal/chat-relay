import fs from "node:fs/promises";
import path from "node:path";
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import {assertSameFixtureDirectory,canonicalFixtureDirectory} from "../../test/fixtures/canonical-directory.mjs";

// Force a real path alias even on runners whose TEMP is already canonical.
// Run all release regression tests in that environment; do not relax guards.
assert.equal(process.platform,"win32");
const workspace=path.resolve(".workspace");
await fs.mkdir(workspace,{recursive:true});
const root=await fs.mkdtemp(path.join(workspace,"path-qa-"));
try{
  const real=path.join(root,"real"),alias=path.join(root,"alias");
  await fs.mkdir(real);
  await fs.symlink(real,alias,"junction");
  assert.notEqual(await fs.realpath(alias),alias,"fixture must exercise a real alias");
  assertSameFixtureDirectory(alias,real);
  assert.equal(canonicalFixtureDirectory(alias),canonicalFixtureDirectory(real));
  assert.throws(()=>assertSameFixtureDirectory(root,real),/paths must identify the same directory/);
  const result=spawnSync(process.execPath,["--test","--test-concurrency=4",
    "test/full-distribution/*.test.mjs","test/full-packaging/*.test.mjs",
    "test/full-desktop/*.test.mjs","test/audit-hardening.test.mjs","test/windows-unicode-transport.test.mjs","test/full-workspaces/workspaces.test.mjs","test/full-integration/launch-authority.test.mjs",
    "test/full-integration/full-preparation.test.mjs",
    "test/full-integration/remote-session.test.mjs"],{
    env:{...process.env,TEMP:alias,TMP:alias},stdio:"inherit",windowsHide:true
  });
  if(result.error)throw result.error;
  if(result.signal||result.status!==0)process.exitCode=result.status||1;
}finally{
  await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
