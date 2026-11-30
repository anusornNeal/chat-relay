import {spawn} from "node:child_process";

// The user-facing Windows launcher returns only after the existing runner has
// acknowledged the GUI or a new Core has started it. No second cloud runner.
const CHANNEL="chat-relay-full-background";
const MARKER="CHAT_RELAY_FULL_BACKGROUND";
export function shouldLaunchFullBackground(options,{platform=process.platform,managed=typeof process.send==="function"}={}){
  return platform==="win32"&&options.full===true&&options.headless!==true&&options.tuiEnabled!==false&&!managed&&Array.isArray(options.launchArgs);
}
export function launchFullBackground({entrypoint,args,timeoutMs=160000}){
  return new Promise(resolve=>{
    let child,ready=false,finished=false,timer;
    const finish=(code)=>{
      if(finished)return;finished=true;clearTimeout(timer);
      if(child?.connected)try{child.disconnect();}catch{}
      child?.unref();
      if(code!==0)console.error("Full desktop launch not acknowledged. Run remote --full --plain for diagnostics.");
      resolve(code);
    };
    try{
      child=spawn(process.execPath,[entrypoint,...args],{detached:true,windowsHide:true,stdio:["ignore","ignore","ignore","ipc"],env:{...process.env,[MARKER]:"1"}});
    }catch{finish(1);return;}
    child.on("message",message=>{
      if(finished||message?.type!==CHANNEL)return;
      if(ready&&message.kind==="accepted"){finish(0);return;}
      if(ready||message.kind!=="ready")return;
      ready=true;
      try{child.send({type:CHANNEL,kind:"ack"},error=>{if(error)finish(1);});}catch{finish(1);}
    });
    child.once("disconnect",()=>finish(1));
    child.once("error",()=>finish(1));
    child.once("exit",()=>finish(1));
    timer=setTimeout(()=>finish(1),timeoutMs);
  });
}
export function createBackgroundHandoff(channel=process){
  if(channel.env?.[MARKER]!=="1"||typeof channel.send!=="function")return null;
  delete channel.env[MARKER];
  let acknowledged=false,flight;
  return {
    get acknowledged(){return acknowledged;},
    announce(){
      if(acknowledged)return Promise.resolve(true);
      if(flight)return flight;
      flight=new Promise(resolve=>{
        let timer,done=false;
        const finish=ok=>{
          if(done)return;done=true;clearTimeout(timer);
          channel.removeListener("message",onAck);channel.removeListener("disconnect",onDisconnect);
          acknowledged=ok;
          if(ok&&channel.connected)try{channel.disconnect();}catch{}
          resolve(ok);
        };
        const onAck=message=>{
          if(message?.type!==CHANNEL||message.kind!=="ack"||done)return;
          channel.removeListener("message",onAck);
          acknowledged=true;
          try{channel.send({type:CHANNEL,kind:"accepted"},error=>finish(!error));}catch{finish(false);}
        };
        const onDisconnect=()=>finish(acknowledged);
        if(!channel.connected){finish(false);return;}
        channel.on("message",onAck);channel.once("disconnect",onDisconnect);
        timer=setTimeout(()=>finish(false),5000);
        try{channel.send({type:CHANNEL,kind:"ready"},error=>{if(error)finish(false);});}catch{finish(false);}
      });
      return flight;
    }
  };
}
