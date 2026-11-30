import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import path from "node:path";
import fs from "node:fs/promises";
import {compareProcessSnapshots,distribution,processTreeSnapshot} from "../../scripts/full-packaging/performance-processes.mjs";
const row=(pid,birth,cpuMs)=>({pid,birth,cpuMs,rssBytes:100,privateBytes:80});
const snapshot=(at,processes)=>({at,processes,count:processes.length,rssBytes:processes.length*100,privateBytes:processes.length*80,complete:true,collectionMs:1});
test("process-tree CPU uses same process identities and reports changing trees as unknown",()=>{
  const a=snapshot(1000,[row(1,"a",10),row(2,"b",5)]);
  const b=snapshot(2000,[row(1,"a",15),row(2,"b",10)]);
  assert.equal(compareProcessSnapshots(a,b).cpuPercent,1);
  assert.equal(compareProcessSnapshots(a,snapshot(2000,[row(1,"a",15)])).cpuPercent,null);
  assert.equal(compareProcessSnapshots(a,snapshot(2000,[row(1,"a",15),row(2,"new",10)])).cpuPercent,null);
  assert.equal(compareProcessSnapshots(a,snapshot(2000,[row(1,"a",1),row(2,"b",10)])).cpuPercent,null);
});
test("latency distributions retain explicit sample count and observed quantiles",()=>{
  assert.deepEqual(distribution([]),{samples:0,min:null,median:null,p95:null,max:null});
  const d=distribution(Array.from({length:100},(_,i)=>i+1));
  assert.equal(d.p95,95);assert.equal(d.median,50);assert.equal(d.samples,100);
});
test("Linux collector identifies an actual owned Node child for installed Full host selection",{skip:process.platform!=="linux",timeout:10000},async t=>{
  // Deliberately rename only this owned child: comm must not stand in for exe.
  const child=spawn(process.execPath,["--eval","require('node:fs').writeFileSync('/proc/self/comm','MainThread');process.send('ready');setInterval(()=>{},1000)"],{stdio:["ignore","ignore","ignore","ipc"]});
  const closed=new Promise(resolve=>child.once("close",resolve));
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");
    let timer;
    try{
      await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("owned collector fixture did not close")),3000);})]);
      t.diagnostic(JSON.stringify({ownedChildClosed:true}));
    }
    finally{clearTimeout(timer);}
  });
  const [ready]=await once(child,"message");
  assert.equal(ready,"ready");
  const comm=(await fs.readFile("/proc/"+child.pid+"/comm","utf8")).trim();
  assert.equal(comm,"MainThread");
  assert.notEqual(comm,path.basename(process.execPath),"the thread name must differ from the executable in this regression");
  const tree=await processTreeSnapshot(process.pid);
  const hosts=tree.processes.filter(row=>row.ppid===process.pid&&row.imageName?.toLowerCase()===path.basename(process.execPath).toLowerCase());
  const owned=hosts.find(row=>row.pid===child.pid);
  assert.ok(owned,"the live owned child must be selectable with the installed host predicate");
  assert.match(owned.birth,/^\d+$/);
  assert.equal(tree.source,"linux-proc-stat");
  t.diagnostic(JSON.stringify({comm,imageName:owned.imageName,ownedChildPid:child.pid}));
});
