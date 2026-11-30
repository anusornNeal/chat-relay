import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
type SnapshotInput={selectedId?:string|null;after?:string};
type Command="session.create"|"session.resume"|"session.new-attempt"|"workspace.ensure"|"job.output"|"job.cancel";
const decode=(value:unknown)=>typeof value==="string"?JSON.parse(value):value;
// Native shell holds bootstrap credentials. JavaScript receives only a bounded
// account-scoped projection and the fixed command set; no generic Core proxy.
export async function createTransport(fixture=false){
  if(import.meta.env.DEV&&fixture){
    const {fixtureSnapshot}=await import("./fixture.mjs");
    return {snapshot:async(_input?:SnapshotInput)=>fixtureSnapshot(),command:async(_action:Command,_input:unknown)=>{throw Error("Fixture is read-only");},subscribe:async(_events,_disconnect,_connect)=>()=>{},fixture:true};
  }
  return {
    snapshot:async(input:SnapshotInput={})=>decode(await invoke("presentation_snapshot",{input})),
    command:async(action:Command,input:unknown)=>decode(await invoke("presentation_command",{action,input})),
    subscribe:async(onEvents,onDisconnect,onConnect)=>{
      const stops:Array<()=>void>=[];
      try{
        stops.push(await listen("presentation-events",e=>onEvents(e.payload)));
        stops.push(await listen("presentation-disconnected",onDisconnect));
        stops.push(await listen("presentation-connected",onConnect));
        return ()=>stops.forEach(stop=>stop());
      }catch(error){stops.forEach(stop=>stop());throw error;}
    },fixture:false
  };
}
