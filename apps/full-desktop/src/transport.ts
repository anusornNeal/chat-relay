import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// The native shell adapter in REL-59/60 must authenticate the host and
// implement these bounded read-only presentation methods. No generic invoke
// proxy, shell command, filesystem operation or control credential in JS.
export async function createTransport(fixture=false){
  if(import.meta.env.DEV && fixture){
    const {fixtureSnapshot}=await import("./fixture.mjs");
    return {snapshot:async()=>fixtureSnapshot(),subscribe:async()=>()=>{},fixture:true};
  }
  return {
    snapshot:async()=>{const value=await invoke("presentation_snapshot");return typeof value==="string"?JSON.parse(value):value;},
    subscribe:async(onEvents,onDisconnect)=>{
      const stopEvents=await listen("presentation-events",e=>onEvents(e.payload));
      try{const stopDisconnect=await listen("presentation-disconnected",onDisconnect);return ()=>{stopEvents();stopDisconnect();};}
      catch(e){stopEvents();throw e;}
    },
    fixture:false
  };
}
