import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {generateKeyPairSync} from "node:crypto";
import {readFullReleaseSettings,localFullPrincipal,fullCacheRoot} from "../../cli/full-launch.mjs";
import {takeFullBootstrap} from "../../agent/full-session-dispatch.mjs";

test("GUI principal uses verified identity and exact current grant with local terminal opt-out",()=>{
  const config={agentId:"agent",terminalEnabled:false,user:{id:"untrusted-config-user"}};
  const server={user:{id:"verified-user"},agents:[{id:"agent",scopes:["*"]}]};
  assert.deepEqual(localFullPrincipal(config,server),{accountId:"verified-user",agentId:"agent",scopes:["read","write"]});
  assert.deepEqual(localFullPrincipal({...config,terminalEnabled:true},{...server,agents:[{id:"agent",scopes:["read"]}]}).scopes,["read"]);
  for(const invalid of [{user:{id:"verified-user"},agents:[]},{user:{id:"verified-user"},agents:[{id:"other",scopes:["*"]}]},{user:{id:"verified-user"},agents:[{id:"agent",scopes:["write"]}]}])assert.throws(()=>localFullPrincipal(config,invalid),{code:"full_unauthorized"});
  const bootstrap={headless:false,coreRunnerId:"core",sessionDirectory:path.resolve("state"),artifact:{artifactId:"a".repeat(64),executablePath:path.resolve("bootstrap.mjs"),capabilities:["full.sessions"]}};
  assert.throws(()=>takeFullBootstrap({CHAT_RELAY_FULL_BOOTSTRAP:JSON.stringify(bootstrap)}),{code:"full_unauthorized"});
  const env={CHAT_RELAY_FULL_BOOTSTRAP:JSON.stringify({...bootstrap,localPrincipal:localFullPrincipal(config,server)})};
  assert.equal(takeFullBootstrap(env).localPrincipal.accountId,"verified-user");assert.equal(env.CHAT_RELAY_FULL_BOOTSTRAP,undefined);
});
test("GUI and headless pins stay separate; ambiguous release transport and insecure source are rejected",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"full-launch-test-"));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const {publicKey}=generateKeyPairSync("ed25519");
  const settings={headlessVersion:"1.0.0-headless",guiVersion:"1.0.0-gui",trustedKeys:{release:publicKey.export({format:"pem",type:"spki"})},sourceDirectory:path.join(root,"headless"),guiSourceUrl:"https://release.example.test/gui"};
  const write=async value=>fs.writeFile(path.join(root,"full-release.json"),JSON.stringify(value));
  await write(settings);
  const headless=await readFullReleaseSettings({home:root});
  assert.equal(headless.requestedVersion,settings.headlessVersion);assert.equal(headless.sourceDirectory,settings.sourceDirectory);assert.equal(headless.sourceUrl,undefined);
  const gui=await readFullReleaseSettings({home:root,headless:false});
  assert.equal(gui.requestedVersion,settings.guiVersion);assert.equal(gui.sourceDirectory,undefined);assert.equal(gui.sourceUrl,settings.guiSourceUrl);
  await write({...settings,sourceUrl:"https://release.example.test/headless"});
  await assert.rejects(readFullReleaseSettings({home:root}),{code:"full_invalid_release_configuration"});
  await write({...settings,guiSourceUrl:"http://release.example.test/gui"});
  await assert.rejects(readFullReleaseSettings({home:root,headless:false}),{code:"full_invalid_release_configuration"});
});

test("official versions isolate trust from local development caches and each other",()=>{
  const home=path.resolve("fixture-home");
  assert.equal(fullCacheRoot(home,{},"1.9.0"),path.join(home,"full-cache"));
  assert.equal(fullCacheRoot(home,{official:true},"2.0.0"),path.join(home,"full-cache-official","2.0.0"));
  assert.notEqual(fullCacheRoot(home,{official:true},"2.0.0"),fullCacheRoot(home,{official:true},"2.0.1"));
  assert.throws(()=>fullCacheRoot(home,{official:true},"../escape"),{code:"full_invalid_release_configuration"});
});
