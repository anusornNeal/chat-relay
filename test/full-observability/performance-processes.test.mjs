import test from "node:test";
import assert from "node:assert/strict";
import {compareProcessSnapshots,distribution} from "../../scripts/full-packaging/performance-processes.mjs";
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
