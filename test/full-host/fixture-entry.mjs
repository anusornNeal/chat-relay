import fs from "node:fs/promises";
import path from "node:path";
import { runFullRuntime } from "../../packages/full-runtime/src/host/runtime.mjs";
let epoch,dir,latest={state:"not-started"};
const waitForAbort=signal=>new Promise(resolve=>{if(signal.aborted)resolve();else signal.addEventListener("abort",resolve,{once:true});});
runFullRuntime({
  initialize:async({ownerEpoch,configuration})=>{epoch=ownerEpoch;dir=configuration.fixtureDirectory;},
  operations:{
    "full.test.echo":{capability:"full.test",handler:async payload=>({echo:payload,epoch})},
    "full.test.wait":{capability:"full.test",handler:async(_,ctx)=>{await waitForAbort(ctx.signal);return {stopped:true};}},
    "full.test.write":{capability:"full.test",handler:async(_,ctx)=>{
      await fs.appendFile(path.join(dir,"effects.txt"),"effect\n");
      latest={state:"running"};
      await waitForAbort(ctx.signal);
      return {cancelRequested:true};
    }},
    "full.test.crash":{capability:"full.test",handler:async()=>{process.exit(71);}},
    "full.test.flood":{capability:"full.test",handler:async(payload,ctx)=>{
      const count=Math.min(10000,Math.max(0,Number(payload.count)||0));
      for(let i=0;i<count;i++)ctx.publish({type:"activity.progress",requestId:"fixture-"+i,at:new Date().toISOString(),action:"fixture.progress",durationMs:i});
      latest={state:"exited",exitCode:0,observed:true};
      ctx.publish({type:"job.changed",requestId:"final-fixture",at:new Date().toISOString(),jobId:"fixture-job",ok:true});
      return latest;
    }},
  },
  snapshot:async({consumerId})=>({ownerEpoch:epoch,consumerId,job:latest,source:"fixture-authoritative"})
});
