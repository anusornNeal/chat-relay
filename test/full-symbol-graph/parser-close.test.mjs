import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {startFullHost} from "../../agent/full-host.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";

const fixtureEntry=fileURLToPath(new URL("./parser-close-fixture-entry.mjs",import.meta.url));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(read,label,accept=value=>Boolean(value),timeout=8000){
  const end=performance.now()+timeout;
  let last;
  while(performance.now()<end){last=await read();if(accept(last))return last;await pause(15);}
  throw Error("Timed out waiting for "+label+"; last observation="+JSON.stringify(last));
}
async function deadline(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}
  finally{clearTimeout(timer);}
}
for(const kind of ["timeout","abort"]){
  test("real parser "+kind+" waits for native termination before settling callers and releasing queued work",{timeout:30000},async t=>{
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-parser-close-"));
    const writerFile=path.join(directory,"writer.txt");
    const scheduler=new CapabilityScheduler({full:true,fileConcurrency:2,fullResourceOptions:{backgroundWorkers:1}});
    const requestController=new AbortController(),writerController=new AbortController();
    let host,protectedResult,coalescedResult,writer,readSettled=false,coalescedSettled=false,wrote=false;
    t.after(async()=>{
      writerController.abort();requestController.abort();
      await host?.request("full.test.release",{},{timeoutMs:1000}).catch(()=>{});
      await host?.dispose();
      await Promise.allSettled([protectedResult,coalescedResult,writer].filter(Boolean));
      await fs.rm(directory,{recursive:true,force:true});
    });
    host=await startFullHost({optIn:true,artifact:{artifactId:"d".repeat(64),executablePath:fixtureEntry,capabilities:["full.test"]},
      coreRunnerId:randomUUID(),configuration:{kind}});
    const baseline=await host.request("full.test.observe");
    const owner={accountId:"parser-close-owner",agentId:"parser-close-agent",taskSessionId:"parser-close-"+kind};
    const options=mode=>({owner,ownerEpoch:host.ownerEpoch,attemptId:randomUUID(),
      claims:[{key:"workspace:parser-close",mode}],priority:mode==="read"?"background":"interactive",dependenciesReady:true,
      ...(mode==="write"?{signal:writerController.signal}:{})});
    protectedResult=scheduler.runFull("fs.read",()=>host.request("full.test.refresh",{},{timeoutMs:20000,waitForSettlement:true,
      ...(kind==="abort"?{signal:requestController.signal}:{})}),options("read")).then(
      result=>{readSettled=true;return {ok:true,result};},
      error=>{readSettled=true;return {ok:false,error:error.code};}
    );
    const accepted=await eventually(()=>host.request("full.test.observe"),"actual Worker accepted a parse request",value=>value.acceptedRequest>0);
    assert.equal(accepted.createdWorkers,1);assert.equal(accepted.workerAlive,true);
    if(kind==="abort"){
      coalescedResult=host.request("full.test.refresh",{},{timeoutMs:20000,waitForSettlement:true}).then(
        result=>{coalescedSettled=true;return {ok:true,result};},
        error=>{coalescedSettled=true;return {ok:false,error:error.code};}
      );
      await eventually(()=>host.request("full.test.observe"),"coalesced refresh caller",value=>value.refreshCalls===2);
      requestController.abort();
    }
    const stopping=await eventually(()=>host.request("full.test.observe"),"native termination requested",value=>value.terminationCalls>0);
    assert.equal(stopping.workerAlive,true,"the real Worker must still be alive at the held native termination boundary");
    assert.equal(stopping.workerExits.length,0);
    assert.equal(stopping.pendingTerminations,1);
    assert.equal(readSettled,false,"refresh cannot settle while its native terminate promise is pending");
    assert.equal(stopping.settledRefreshCalls,0);
    if(kind==="abort")assert.equal(coalescedSettled,false,"all coalesced callers must await the same cleanup");
    writer=scheduler.runFull("fs.write",async()=>{
      wrote=true;await fs.writeFile(writerFile,"writer admitted after actual parser exit");
    },options("write"));
    writer.catch(()=>{});
    await eventually(()=>({pending:scheduler.snapshot().fullResources.pending,wrote}),"opposing writer queued or incorrectly admitted",value=>value.pending===1||value.wrote);
    assert.equal(wrote,false,"workspace ownership cannot be released before actual parser termination");
    assert.equal(scheduler.snapshot().fullResources.pending,1);
    const held=await host.request("full.test.observe");
    assert.equal(held.pid,baseline.pid);assert.equal(held.ownerEpoch,baseline.ownerEpoch);
    assert.equal(held.workerAlive,true);assert.equal(held.createdWorkers,1);
    await host.request("full.test.release");
    const result=await deadline(protectedResult,3000,"refresh did not settle after actual Worker exit");
    const second=coalescedResult?await deadline(coalescedResult,3000,"coalesced caller did not settle"):null;
    const expected=kind==="timeout"?"full_graph_parser_timeout":"full_graph_cancelled";
    if(kind==="timeout"){assert.equal(result.ok,true);assert.equal(result.result.published,false);assert.equal(result.result.error,expected);}
    else {assert.deepEqual(result,{ok:false,error:"full_outcome_unknown"});assert.equal(second.ok,true);assert.equal(second.result.published,false);assert.equal(second.result.error,expected);}
    await deadline(writer,3000,"queued writer did not resume after actual Worker exit");
    assert.equal(await fs.readFile(writerFile,"utf8"),"writer admitted after actual parser exit");
    const stopped=await host.request("full.test.observe");
    assert.equal(stopped.lastResult.error,expected);
    assert.equal(stopped.lastResult.published,false);
    assert.equal(stopped.workerAlive,false);assert.equal(stopped.workerExits.length,1);
    assert.equal(stopped.createdWorkers,1,"no replay or replacement Worker on cancellation");
    assert.equal(stopped.terminationCalls,1,"all close paths share one native terminate operation");
    assert.equal(stopped.pendingTerminations,0);assert.deepEqual(stopped.terminationErrors,[]);
    assert.equal(stopped.settledRefreshCalls,kind==="abort"?2:1);
    assert.deepEqual(stopped.abortListeners,kind==="abort"?[0,0]:[0],"parser abort listeners must be removed for every settled caller");
    assert.equal(stopped.messagePorts,baseline.messagePorts);
    assert.equal(stopped.graph.state,"missing");assert.equal(stopped.graph.revision,null);
    assert.equal(scheduler.snapshot().fullResources.active,0);
    assert.equal(scheduler.snapshot().fullResources.pending,0);
    const exit=await host.dispose();
    assert.equal(exit.confirmed,true);assert.equal(exit.code,0);assert.notEqual(exit.forced,true);
    t.diagnostic(JSON.stringify({kind,actualWorkerExit:stopped.workerExits[0],createdWorkers:stopped.createdWorkers,
      coalescedCallers:stopped.settledRefreshCalls,terminationCalls:stopped.terminationCalls,
      sameHostPid:stopped.pid===baseline.pid,queuedWriterResumed:true,normalHostExit:exit.code,
      scope:"production default parser and actual native Worker; test-only held termination boundary in isolated host"}));
  });
}
