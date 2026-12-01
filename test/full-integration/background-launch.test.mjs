import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {fileURLToPath} from "node:url";
import {shouldLaunchFullBackground,launchFullBackground} from "../../cli/full-background.mjs";
import {shouldUseTui} from "../../cli/tui.mjs";
test("Windows Full GUI replaces the TUI; explicit foreground and headless bypass detachment",()=>{
  const full={full:true,launchArgs:["remote","--full"]},win={platform:"win32",managed:false};
  assert.equal(shouldLaunchFullBackground(full,win),true);
  assert.equal(shouldLaunchFullBackground({...full,tuiEnabled:false},win),false);
  assert.equal(shouldLaunchFullBackground({...full,headless:true},win),false);
  assert.equal(shouldLaunchFullBackground(full,{...win,managed:true}),false);
  assert.equal(shouldLaunchFullBackground(full,{...win,platform:"linux"}),false);
  const lite={launchArgs:["remote"]};
  assert.equal(shouldLaunchFullBackground(lite,win),false);
  assert.equal(shouldUseTui(lite,{isTTY:true}),true);
  assert.equal(shouldUseTui({...full,headless:true},{isTTY:true}),false);
  assert.equal(shouldUseTui({...full,tuiEnabled:true}),false);
});
test("detached handoff survives launcher IPC disconnect",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-background-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const entry=path.join(dir,"fixture.mjs"),marker=path.join(dir,"finished.txt");
  const module=new URL("../../cli/full-background.mjs",import.meta.url).href;
  await fs.writeFile(entry,'import {createBackgroundHandoff} from '+JSON.stringify(module)+'; import fs from "node:fs/promises"; const h=createBackgroundHandoff(); if(!await h.announce())process.exit(9); await fs.writeFile(process.argv[2],"continued");');
  assert.equal(await launchFullBackground({entrypoint:entry,args:[marker],timeoutMs:10000}),0);
  const end=Date.now()+5000;let result;
  while(Date.now()<end){try{result=await fs.readFile(marker,"utf8");break;}catch{await new Promise(r=>setTimeout(r,50));}}
  assert.equal(result,"continued");
});
test("pre-ready exit is not a successful launch",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-background-fail-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const entry=path.join(dir,"fixture.mjs");await fs.writeFile(entry,"process.exit(1);");
  assert.equal(await launchFullBackground({entrypoint:entry,args:[],timeoutMs:5000}),1);
});
