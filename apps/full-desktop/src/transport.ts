import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
type SnapshotInput={selectedId?:string|null;after?:string};
type Command="job.output"|"changes.list"|"changes.diff"|"agent.quit";
const decode=(value:unknown)=>typeof value==="string"?JSON.parse(value):value;
// Native bootstrap retains all credentials. The page only receives bounded,
// account-scoped projections and these explicit monitor operations.
export async function createTransport(fixture=false){
  if(import.meta.env.DEV&&fixture){
    const {fixtureSnapshot}=await import("./fixture.mjs");
    return {snapshot:async(_input?:SnapshotInput)=>fixtureSnapshot(),
      command:async(_action:Command,_input:unknown)=>{throw Error("Fixture is read-only");},
      subscribe:async(_events,_disconnect,_connect,_quit?:()=>void)=>()=>{},
      ready:async()=>({quitRequested:false}),fixture:true};
  }
  return {
    snapshot:async(input:SnapshotInput={})=>decode(await invoke("presentation_snapshot",{input})),
    command:async(action:Command,input:unknown)=>decode(await invoke("presentation_command",{action,input})),
    ready:async():Promise<{quitRequested?:boolean}>=>decode(await invoke("presentation_window_ready")),
    subscribe:async(onEvents,onDisconnect,onConnect,onQuit?:()=>void)=>{
      const stops:Array<()=>void>=[];
      try{
        stops.push(await listen("presentation-events",e=>onEvents(e.payload)));
        stops.push(await listen("presentation-disconnected",onDisconnect));
        stops.push(await listen("presentation-connected",onConnect));
        if(onQuit)stops.push(await listen("presentation-quit-requested",onQuit));
        return ()=>stops.forEach(stop=>stop());
      }catch(error){stops.forEach(stop=>stop());throw error;}
    },fixture:false
  };
}
