import {runFullRuntime} from "./runtime.mjs";
import {createSessionProvider} from "./session-provider.mjs";

const sessions=createSessionProvider();
let epoch=null;
runFullRuntime({
  initialize:async context=>{epoch=context.ownerEpoch;await sessions.initialize(context);},
  drain:async()=>sessions.close(),
  operations:{
    "full.host.health":{capability:"full.host",handler:async()=>({available:true,ownerEpoch:epoch,providers:sessions.available()?["sessions"]:[]})},
    ...sessions.operations
  },
  snapshot:async context=>({...await sessions.snapshot(context),ownerEpoch:epoch,cursor:{consumerId:context.consumerId,producerEpoch:epoch,sequence:0}})
});
