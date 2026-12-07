import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { needsRelayLogin } from "../cli/device-login.mjs";
test("explicit relay target triggers reauthentication only on change",()=>{
 assert.equal(needsRelayLogin({relayUrl:"https://host.example"},"https://self.example"),true);
 assert.equal(needsRelayLogin({relayUrl:"https://self.example/"},"https://self.example"),false);
 assert.equal(needsRelayLogin({relayUrl:"https://host.example"},undefined),false);
});
test("default wrangler is not tied to production",()=>{
 const config=fs.readFileSync("wrangler.jsonc","utf8");
 assert.doesNotMatch(config,/anusorn-hank|googleusercontent/);
});
test("selfhost cannot fall back to production config",()=>{
 const result=spawnSync(process.execPath,["scripts/deploy-worker.mjs","selfhost"],{encoding:"utf8"});
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/Missing wrangler.selfhost.jsonc/);
});
test("production deploy requires explicit opt in",()=>{
 const result=spawnSync(process.execPath,["scripts/deploy-worker.mjs","production"],{encoding:"utf8",env:{...process.env,CHAT_RELAY_PRODUCTION_DEPLOY:""}});
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/CHAT_RELAY_PRODUCTION_DEPLOY/);
});

function workflowJob(file, name) {
 const yaml=fs.readFileSync(file,"utf8").replace(/\r\n/g,"\n");
 const marker="\n  "+name+":\n";
 const start=yaml.indexOf(marker);
 assert.notEqual(start,-1,"Missing workflow job: "+name);
 const rest=yaml.slice(start+marker.length);
 const end=rest.search(/^  [\w-]+:\s*$/m);
 return end<0?rest:rest.slice(0,end);
}
function assertRequiredJobs(file, job, required) {
 const body=workflowJob(file,job);
 const match=body.match(/^    needs:\s*\[([^\]\n]+)\]/m);
 assert.ok(match,job+" must declare direct dependencies");
 const dependencies=match[1].split(",").map(value=>value.trim());
 for(const dependency of required) {
   assert.ok(dependencies.includes(dependency),job+" must wait for "+dependency);
   workflowJob(file,dependency);
 }
 // An unconditional status override could ignore failed dependencies.
 assert.doesNotMatch(body,/^    if:.*\b(?:always|failure|cancelled)\s*\(/m);
}
test("production Worker and npm release require successful browser authentication regression",()=>{
 assertRequiredJobs(".github/workflows/ci.yml","deploy-worker",["integration","browser-auth"]);
 assertRequiredJobs(".github/workflows/publish.yml","publish",["full-windows","browser-auth"]);
});
test("Full candidate verifies relevant direct main pushes as well as pull requests",()=>{
 const yaml=fs.readFileSync(".github/workflows/full-candidate.yml","utf8").replace(/\r\n/g,"\n");
 const trigger=yaml.match(/^on:\n([\s\S]*?)^permissions:/m)?.[1];
 assert.ok(trigger);
 const push=trigger.match(/^  push:\n([\s\S]*?)(?=^  [\w-]+:|(?![\s\S]))/m)?.[1];
 const pr=trigger.match(/^  pull_request:\n([\s\S]*)$/m)?.[1];
 assert.ok(push,"Full candidate must run on direct pushes");
 assert.match(push,/^    branches: \[main\]$/m);
 const filters=block=>[...block.matchAll(/^      - (.+)$/gm)].map(match=>match[1]);
 assert.ok(pr);
 assert.ok(filters(push).length>0);
 assert.deepEqual(filters(push),filters(pr),"Direct pushes and PRs must use the same runtime path filters");
});
test("Full candidate only treats unsupported headless targets as experimental",()=>{
 const workflow=".github/workflows/full-candidate.yml";
 const candidate=workflowJob(workflow,"candidate"),headless=workflowJob(workflow,"remote-headless");
 assert.match(candidate,/runs-on: windows-latest/);
 assert.doesNotMatch(candidate,/continue-on-error/);
 assert.match(headless,/os: windows-latest\n\s+experimental: false/);
 for(const os of ["macos-15-intel","ubuntu-24.04"])assert.match(headless,new RegExp("os: "+os+"\\n\\s+experimental: true"));
 assert.match(headless,/continue-on-error: \$\{\{ matrix\.experimental \}\}/);
 assert.match(headless,/test\/full-\*\/\*\.test\.mjs/);
 assert.match(headless,/remote-smoke\.mjs/);
 assert.doesNotMatch(workflowJob(".github/workflows/ci.yml","windows-runtime"),/continue-on-error/);
 assert.doesNotMatch(workflowJob(".github/workflows/ci.yml","macos-runtime"),/continue-on-error/);
});
