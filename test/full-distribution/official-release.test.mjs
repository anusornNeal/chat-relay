import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {generateKeyPairSync} from "node:crypto";
import {officialTarget,officialFullSettings,fetchOfficialFullRelease} from "../../cli/full-release-official.mjs";

const target={coreVersion:"2.0.0",requestedVersion:"2.0.0-gui",platform:"win32",arch:"x64"};
test("official defaults are version- and target-pinned to the published Core",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-release-pin-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const pinPath=path.join(root,"pin.json");
  const publicKey=generateKeyPairSync("ed25519").publicKey.export({type:"spki",format:"pem"});
  const options={...target,pinPath,headless:false};
  await assert.rejects(officialFullSettings(options),{code:"full_release_unconfigured"});
  await fs.writeFile(pinPath,JSON.stringify({version:"2.0.0",publicKey}));
  const settings=await officialFullSettings(options);
  assert.equal(settings.requestedVersion,"2.0.0-gui");
  assert.equal(settings.official,true);
  assert.equal(settings.trustedKeys.get("official-release"),publicKey);
  assert.equal((await officialFullSettings({...options,headless:true})).requestedVersion,"2.0.0-headless");
  await assert.rejects(officialFullSettings({...options,coreVersion:"2.0.1"}),{code:"full_invalid_release_configuration"});
  await assert.rejects(officialFullSettings({...options,platform:"linux"}),{code:"full_official_target_unsupported"});
  assert.throws(()=>officialTarget({...target,requestedVersion:"1.9.0-gui"}),{code:"full_invalid_release_configuration"});
});
test("official assets are lazy, pinned, anonymous and accept only the expected Github CDN redirect",async()=>{
  const calls=[];
  const response=await fetchOfficialFullRelease(target,AbortSignal.timeout(10000),async(url,options)=>{
    calls.push(String(url));
    assert.equal(options.credentials,"omit");
    if(url.hostname==="github.com"){
      assert.equal(options.redirect,"manual");
      return new Response(null,{status:302,headers:{location:"https://release-assets.githubusercontent.com/asset?token=fixture"}});
    }
    assert.equal(options.redirect,"error");
    return calls.length===2?new Response('{"fixture":true}'):new Response(Uint8Array.of(1,2,3));
  });
  assert.equal(calls[0],"https://github.com/anusornNeal/chat-relay/releases/download/v2.0.0/full-win32-x64-gui-manifest.json");
  assert.equal(calls.length,2);
  const parts=[];for await(const chunk of response.artifact)parts.push(Buffer.from(chunk));
  assert.deepEqual([...Buffer.concat(parts)],[1,2,3]);
  assert.equal(calls.length,4);
  assert.ok(calls[2].endsWith("full-win32-x64-gui-artifact.tar"));
  for(const location of ["http://release-assets.githubusercontent.com/asset","https://untrusted.test/asset","https://release-assets.githubusercontent.com:444/asset","https://user@objects.githubusercontent.com/asset"]){
    let count=0;
    await assert.rejects(fetchOfficialFullRelease(target,undefined,async()=>{count++;return new Response(null,{status:302,headers:{location}});}),{code:"full_download_failed"});
    assert.equal(count,1);
  }
});
