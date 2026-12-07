import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalUsageHistory } from "../agent/local-usage.mjs";
import { TerminalManager } from "../agent/terminal-manager.mjs";

test("terminal wait distributions, empty polls and overlap are numeric, bounded and persistent",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-poll-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"usage.json");
  let now=Date.parse("2026-12-07T00:00:00Z");
  const h=new LocalUsageHistory({file,now:()=>now,autoFlush:false});
  let release;
  const first=h.observeTerminalRead(1000,async observe=>{
    await new Promise(r=>release=r);
    observe({status:"running",chunks:[]},1000);
    return {chunks:[]};
  });
  await h.observeTerminalRead(0,async observe=>{
    observe({status:"running",chunks:[{text:"SECRET_TERMINAL_OUTPUT"}]},0);
    // Compact output can be empty even though new raw output was present.
    return {chunks:[]};
  });
  release();await first;
  await h.observeTerminalRead(500,async observe=>{observe({status:"exited",chunks:[]},70);});
  await assert.rejects(h.observeTerminalRead(0,async()=>{throw Error("SECRET_ERROR");}),/SECRET_ERROR/);
  const stats=h.stats().terminalReads;
  assert.equal(stats.reads,4);assert.equal(stats.failed,1);assert.equal(stats.successfulReads,3);
  assert.equal(stats.liveReads,2);assert.equal(stats.emptyPolls,1);assert.equal(stats.emptyPollRatio,0.5);
  assert.equal(stats.peakConcurrent,2);assert.equal(stats.overlappingStarts,1);
  assert.equal(stats.requestedWaitTotalMs,1500);assert.equal(stats.actualWaitTotalMs,1070);
  assert.equal(stats.actualPercentiles.p50UpperMs,0);assert.equal(stats.actualPercentiles.p95UpperMs,1000);
  h.close();
  assert.ok(!(await fs.readFile(file,"utf8")).includes("SECRET"));
  const restored=new LocalUsageHistory({file,now:()=>now,autoFlush:false});
  assert.deepEqual(restored.stats().terminalReads,stats);
  now+=30*86400000;
  assert.equal(restored.stats().terminalReads.reads,0);restored.close();
  // Old snapshots are read without fabricated metric samples.
  await fs.writeFile(file,JSON.stringify({version:1,days:{}}));
  assert.equal(new LocalUsageHistory({file,now:()=>now,autoFlush:false}).stats().terminalReads.reads,0);
});

test("real terminal wait measures only waiter time and observes output before compaction",async t=>{
  const manager=new TerminalManager({fastExec:false});
  t.after(()=>manager.close());
  const history=new LocalUsageHistory({autoFlush:false});
  const cwd=process.cwd();
  const cmd=process.platform==="win32"?"Start-Sleep -Milliseconds 1000; Write-Output fixture":"sleep 1; echo fixture";
  const session=manager.start(cmd,cwd);
  const read=(afterSeq,waitMs,mode="summary")=>history.observeTerminalRead(waitMs,observe=>
    manager.readCompact(session.sessionId,afterSeq,8192,waitMs,mode,undefined,undefined,observe));
  try{
    const first=await read(0,50);
    assert.equal(first.status,"running");
    const second=await read(first.nextSeq,5000);
    assert.ok(second.capturedChars>0 || second.status==="exited");
    const metrics=history.stats().terminalReads;
    assert.equal(metrics.reads,2);
    assert.equal(metrics.emptyPolls,1);
    assert.ok(metrics.actualWaitTotalMs>=40);
    assert.ok(metrics.actualWaitTotalMs<5050);
  }finally{await manager.kill(session.sessionId).catch(()=>{});}
});
