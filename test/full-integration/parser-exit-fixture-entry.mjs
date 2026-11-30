import fs from "node:fs/promises";
import {createRequire,syncBuiltinESMExports} from "node:module";
import {getActiveResourcesInfo} from "node:process";

// This isolated test child retains the production default parser factory.
// Its only injection is a preload on the actual AST Worker that exits after a
// real parse request reaches a deterministic barrier.
const require=createRequire(import.meta.url),threads=require("node:worker_threads");
const NativeWorker=threads.Worker;
const parserUrl=new URL("../../packages/full-runtime/src/intelligence/graph/worker.mjs",import.meta.url);
const preloadUrl=new URL("./parser-exit-preload.mjs",import.meta.url);
const barrier=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT*3),gate=new Int32Array(barrier);
let createdWorkers=0;
const workerExits=[];
threads.Worker=class extends NativeWorker{
  constructor(url,options={}){
    const parser=String(url)===parserUrl.href;
    super(url,parser?{...options,
      execArgv:[...(options.execArgv??process.execArgv),"--import",preloadUrl.href],
      workerData:{...options.workerData,relayParserExitBarrier:barrier}
    }:options);
    if(parser){
      createdWorkers++;
      const threadId=this.threadId;
      this.once("exit",code=>workerExits.push({threadId,code}));
    }
  }
};
syncBuiltinESMExports();
const [{runFullRuntime},{openSessionStore},{createLocalIntelligence}]=await Promise.all([
  import("../../packages/full-runtime/src/host/runtime.mjs"),
  import("../../packages/full-runtime/src/session/store.mjs"),
  import("../../packages/full-runtime/src/integration/local-intelligence.mjs")
]);
const principal={accountId:"fault-owner",agentId:"fault-agent",scopes:["read","write","terminal"]};
let store,local,taskSessionId,workspaceId,epoch,active=false;
function release(){Atomics.store(gate,2,1);Atomics.notify(gate,2);}
function observe(){
  const view=local.capture();
  return {taskSessionId,workspaceId,ownerEpoch:epoch,pid:process.pid,active,
    acceptedRequest:Atomics.load(gate,1),createdWorkers,workerExits:[...workerExits],
    messagePorts:getActiveResourcesInfo().filter(type=>type==="MessagePort").length,
    files:{state:view.files.state,revision:view.files.revision},
    graph:{state:view.graph.state,revision:view.graph.revision},
    durableRevision:store.readWorkspaceRevision({principal,taskSessionId,workspaceId}),
    facts:local.task().session.facts
  };
}
runFullRuntime({
  async initialize({ownerEpoch,configuration}){
    epoch=ownerEpoch;
    store=openSessionStore({directory:configuration.sessionDirectory,ownerEpoch});
    const created=store.ensure({principal,intent:"create",idempotencyKey:"parser-exit",projectKey:"fault-project"});
    taskSessionId=created.session.taskSessionId;workspaceId="fault-workspace";
    const root=await fs.realpath(configuration.repo);
    const bound=store.setWorkspace({principal,taskSessionId,expectedRevision:created.session.revision,binding:{
      workspaceId,taskSessionId,workspaceKind:"git",mode:"main",state:"ready",rootRef:root,primaryRootRef:root,
      baseCommit:configuration.baseCommit,branch:"main"
    }});
    store.checkpoint({principal,taskSessionId,expectedRevision:bound.revision,facts:{summary:"durable before parser exit"}});
    local=await createLocalIntelligence({store,principal,taskSessionId,
      admit:async(_request,work)=>work(),
      checkTarget:async target=>target===root||target.startsWith(root+"\\")||target.startsWith(root+"/"),
      limits:{source:{maxPaths:128},index:{maxFiles:128},graph:{files:128,chunk:16,timeoutMs:15000}}
    });
  },
  async drain(){release();await local?.close();store?.close();},
  operations:{
    "full.test.observe":{capability:"full.test",handler:async()=>observe()},
    "full.test.arm":{capability:"full.test",handler:async()=>{
      if(active)throw Error("fixture refresh already running");
      Atomics.store(gate,1,0);Atomics.store(gate,2,0);Atomics.store(gate,0,1);
      return {armed:true};
    }},
    "full.test.release":{capability:"full.test",handler:async()=>{release();return {released:true};}},
    "full.test.refresh":{capability:"full.test",handler:async(_input,context)=>{
      active=true;try{return await local.refresh({force:true,signal:context.signal});}
      finally{active=false;}
    }},
    "full.test.lookup":{capability:"full.test",handler:async input=>local.lookup(input)}
  }
});
