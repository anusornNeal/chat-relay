import assert from "node:assert/strict";
import fs from "node:fs";

// Win32's JS realpath implementation can retain DOS 8.3 names. Native
// canonicalization is for trusted fixture directories, not authorization.
export function canonicalFixtureDirectory(directory) {
  const canonical=fs.realpathSync.native(directory);
  assert.ok(fs.statSync(canonical).isDirectory());
  return canonical;
}

// Test directory identity, not the spelling returned by PowerShell/Node.
export function assertSameFixtureDirectory(actual,expected) {
  const left=fs.statSync(actual,{bigint:true}),right=fs.statSync(expected,{bigint:true});
  assert.ok(left.isDirectory()&&right.isDirectory(),"both paths must be directories");
  assert.notEqual(right.ino,0n,"fixture filesystem must expose directory identity");
  assert.deepEqual([left.dev,left.ino],[right.dev,right.ino],"paths must identify the same directory");
}
