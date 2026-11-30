import {createRequire,syncBuiltinESMExports} from "node:module";
import {getActiveResourcesInfo} from "node:process";
import {getEventListeners} from "node:events";

// Isolated test child only. The production parser factory still constructs a
// real Worker and loads the production parser. Delay its native terminate call
// to make unfinished termination observable without racing a fast OS exit.
const require=createRequire(import.meta.url),threads=require("node:worker_threads");
const NativeWorker=threads.Worker;
const parserUrl=new URL("../../packages/full-runtime/src/intelligence/graph/worker.mjs",import.meta.url);
const preloadUrl=new URL("../full-integration/parser-exit-preload.mjs",import.meta.url);
const barrier=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT*3),gate=new Int32Array(barrier);
Atomics.store(gate,0,1);
const workers=[],tracked=new WeakSet(),terminations=new Map();
let releaseRequested=false,terminationCalls=0;
function releaseTermination(){
  releaseRequested=true;
  for(const entry of terminations.values())entry.start();
  return {released:true};
}
threads.Worker=class extends NativeWorker{
  constructor(url,options={}){
    const parser=String(url)===parserUrl.href;
    super(url,parser?{...options,
      execArgv:[...(options.execArgv??process.execArgv),"--import",preloadUrl.href],
      workerData:{...options.workerData,relayParserExitBarrier:barrier}
    }:options);
    if(parser){
      tracked.add(this);
      const row={worker:this,threadId:this.threadId,exited:false,code:null};
      workers.push(row);
      this.once("exit",code=>{row.exited=true;row.code=code;});
    }
  }
  terminate(){
    if(!tracked.has(this))return super.terminate();
    terminationCalls++;
    const previous=terminations.get(this);
    if(previous)return previous.promise;
    const entry={started:false,done:false,error:null,start:null,promise:null};
    entry.promise=new Promise((resolve,reject)=>{
      entry.start=()=>{
        if(entry.started)return;
        entry.started=true;
        Promise.resolve().then(()=>NativeWorker.prototype.terminate.call(this)).then(
          code=>{entry.done=true;resolve(code);},
          error=>{entry.done=true;entry.error=error?.code??error?.name??"termination-failed";reject(error);}
        );
      };
    });
    terminations.set(this,entry);
    if(releaseRequested)entry.start();
    return entry.promise;
  }
};
syncBuiltinESMExports();
process.once("disconnect",releaseTermination);
const [{runFullRuntime},{createSymbolGraph}]=await Promise.all([
  import("../../packages/full-runtime/src/host/runtime.mjs"),
  import("../../packages/full-runtime/src/intelligence/graph/index.mjs")
]);
const scope={accountId:"parser-close-owner",agentId:"parser-close-agent",projectId:"parser-close-project",workspaceId:"parser-close-workspace"};
const revision={workspaceId:scope.workspaceId,generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"};
const file={path:"source.ts",fingerprint:"sha256:"+"b".repeat(64),text:"export const parserClose=1;\n"};
let graph,epoch,refreshCalls=0,settledRefreshCalls=0,lastResult=null,disposed=false;
const requestSignals=[];
function observe(){
  const view=graph.capture({principal:scope});
  return {pid:process.pid,ownerEpoch:epoch,createdWorkers:workers.length,
    workerAlive:workers.some(row=>!row.exited&&row.worker.threadId>0),
    workerExits:workers.filter(row=>row.exited).map(({threadId,code})=>({threadId,code})),
    acceptedRequest:Atomics.load(gate,1),terminationCalls,
    pendingTerminations:[...terminations.values()].filter(entry=>!entry.done).length,
    terminationErrors:[...terminations.values()].map(entry=>entry.error).filter(Boolean),
    refreshCalls,settledRefreshCalls,lastResult,abortListeners:requestSignals.map(signal=>getEventListeners(signal,"abort").length),
    graph:{state:view.state,revision:view.revision},
    messagePorts:getActiveResourcesInfo().filter(type=>type==="MessagePort").length};
}
runFullRuntime({
  initialize({ownerEpoch,configuration}){
    if(!["timeout","abort"].includes(configuration?.kind))throw Error("invalid parser close fixture");
    epoch=ownerEpoch;
    graph=createSymbolGraph({scope,fileIndex:{capture:()=>({scope,state:"current",revision,files:[file]})},
      limits:{files:1,chunk:1,timeoutMs:configuration.kind==="timeout"?50:15000}});
  },
  drain(){
    releaseTermination();
    if(graph&&!disposed){disposed=true;graph.dispose({principal:scope});}
  },
  operations:{
    "full.test.observe":{capability:"full.test",handler:async()=>observe()},
    "full.test.release":{capability:"full.test",handler:async()=>releaseTermination()},
    "full.test.refresh":{capability:"full.test",handler:async(_input,context)=>{
      refreshCalls++;requestSignals.push(context.signal);
      try{lastResult=await graph.refresh({principal:scope,signal:context.signal});return lastResult;}
      finally{settledRefreshCalls++;}
    }}
  }
});
