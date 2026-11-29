import { runFullRuntime } from "./runtime.mjs";

// Foundation composition root: only host health is available. REL-60 wires
// actual session/resource/context/verification adapters; no unsupported
// capabilities are advertised by this scaffold.
let epoch=null;
runFullRuntime({
  initialize:async({ownerEpoch})=>{epoch=ownerEpoch;},
  operations:{
    "full.host.health":{capability:"full.host",handler:async()=>({available:true,ownerEpoch:epoch,providers:[]})},
  },
  snapshot:async()=>({available:true,ownerEpoch:epoch,providers:[],jobs:[],gap:true})
});
