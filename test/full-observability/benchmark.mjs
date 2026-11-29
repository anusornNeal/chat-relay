import {performance} from "node:perf_hooks";
import {createDiagnostics} from "../../packages/full-runtime/src/observability/diagnostics.mjs";
const scope={accountId:"bench",agentId:"agent",taskSessionId:"task"};
const count=50000;
const events=Array.from({length:count},(_,i)=>({type:"tool.completed",producerEpoch:"bench",sequence:i+1,requestId:"req-"+i,taskSessionId:"task",action:"fs.read",durationMs:5,requestBytes:100,responseBytes:500,localMeasurement:{source:"monotonic-local",durationMs:2}}));
const rows=[];
for(const mode of ["normal","debug","profile"]){
  const timings=[];
  for(let run=0;run<6;run++){
    const d=createDiagnostics({scope});
    if(mode!=="normal")d.setMode({principal:scope,mode,confirmed:true});
    const start=performance.now();
    for(let i=0;i<count;i+=64)d.ingest({principal:scope,events:events.slice(i,i+64)});
    const elapsed=performance.now()-start;
    if(run)timings.push(elapsed);
  }
  timings.sort((a,b)=>a-b);
  rows.push({mode,events:count,medianMs:timings[2],microsecondsPerEvent:timings[2]*1000/count,samplesMs:timings});
}
console.log(JSON.stringify({kind:"local-projection-microbenchmark",node:process.version,platform:process.platform,arch:process.arch,limitations:"synthetic scoped event batches; excludes Core IPC, disk, model reasoning and real tool latency",rows},null,2));
