import fs from "node:fs/promises";
import {getActiveResourcesInfo} from "node:process";
import {runFullRuntime} from "../../packages/full-runtime/src/host/runtime.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createLocalIntelligence} from "../../packages/full-runtime/src/integration/local-intelligence.mjs";

// Test-only deterministic barriers around the existing pressure-provider
// contract. Git IO, index publication, SQLite, parser Worker and cancellation
// all run unmodified in a real supervised child. This is not an OS-low-memory
// experiment or a public remote cancel operation.
const principal={accountId:"pressure-owner",agentId:"pressure-agent",scopes:["read","write","terminal"]};
let store,local,taskSessionId,workspaceId,activeSignal;
let checks={index:0,graph:0},gate=null,pressure=false,lastResult=null,active=false;
function releaseGate(){const previous=gate;gate=null;previous?.release();}
async function pressureCheckpoint(){
  const files=local.capture().files;
  const stage=["missing","rebuilding"].includes(files.state)?"index":"graph";
  checks[stage]++;
  const waiting=gate;
  if(waiting?.stage===stage&&checks[stage]>=waiting.after){
    waiting.reached=true;
    let abort;
    await new Promise(resolve=>{
      abort=()=>resolve();
      waiting.release=resolve;
      if(activeSignal?.aborted)resolve();
      else activeSignal?.addEventListener("abort",abort,{once:true});
    });
    activeSignal?.removeEventListener("abort",abort);
    if(gate===waiting)gate=null;
  }
  return pressure;
}
function observe(){
  const view=local.capture();
  return {
    taskSessionId,workspaceId,active,checks:{...checks},gate:gate?.reached?gate.stage:null,
    messagePorts:getActiveResourcesInfo().filter(type=>type==="MessagePort").length,
    files:{state:view.files.state,revision:view.files.revision,stats:view.files.stats},
    graph:{state:view.graph.state,revision:view.graph.revision,stats:view.graph.stats},
    durableRevision:store.readWorkspaceRevision({principal,taskSessionId,workspaceId}),
    facts:local.task().session.facts,
    lastResult
  };
}
runFullRuntime({
  async initialize({ownerEpoch,configuration}){
    store=openSessionStore({directory:configuration.sessionDirectory,ownerEpoch});
    const created=store.ensure({principal,intent:"create",idempotencyKey:"pressure-fixture",projectKey:"pressure-project"});
    taskSessionId=created.session.taskSessionId;workspaceId="pressure-workspace";
    const root=await fs.realpath(configuration.repo);
    const bound=store.setWorkspace({principal,taskSessionId,expectedRevision:created.session.revision,binding:{
      workspaceId,taskSessionId,workspaceKind:"git",mode:"main",state:"ready",rootRef:root,primaryRootRef:root,
      baseCommit:configuration.baseCommit,branch:"main"
    }});
    store.checkpoint({principal,taskSessionId,expectedRevision:bound.revision,facts:{summary:"durable fixture checkpoint"}});
    local=await createLocalIntelligence({
      store,principal,taskSessionId,
      // The parent holds the actual Core scheduler reservation. The host
      // must never acquire a second worker permit while the parent waits.
      admit:async(_request,work)=>work(),
      checkTarget:async target=>target===root||target.startsWith(root+"\\")||target.startsWith(root+"/"),
      checkPressure:pressureCheckpoint,
      limits:{source:{maxPaths:4000},index:{maxFiles:4000,chunk:32},graph:{files:2000,chunk:16,timeoutMs:10000}}
    });
  },
  async drain(){releaseGate();await local?.close();store?.close();},
  operations:{
    "full.test.observe":{capability:"full.test",handler:async()=>observe()},
    "full.test.arm":{capability:"full.test",handler:async input=>{
      if(active||!["index","graph"].includes(input.stage)||!Number.isSafeInteger(input.after)||input.after<1||input.after>10)throw Error("invalid fixture barrier");
      releaseGate();checks={index:0,graph:0};pressure=false;
      gate={stage:input.stage,after:input.after,reached:false,release:()=>{}};
      return {armed:true};
    }},
    "full.test.release":{capability:"full.test",handler:async input=>{pressure=input.pressure===true;releaseGate();return {pressure};}},
    "full.test.refresh":{capability:"full.test",handler:async(_input,context)=>{
      active=true;activeSignal=context.signal;
      try{lastResult=await local.refresh({force:true,signal:context.signal});return lastResult;}
      finally{active=false;activeSignal=null;}
    }},
    "full.test.search":{capability:"full.test",handler:async input=>local.search(input)},
    "full.test.dependencies":{capability:"full.test",handler:async input=>local.dependencies(input)}
  }
});
