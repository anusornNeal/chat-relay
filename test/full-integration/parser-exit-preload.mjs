// Test-only preload inside the real production AST Worker. Arm/release use a
// shared barrier so the parent can observe control responsiveness before an
// abrupt Worker exit. No parser implementation or runtime error handler changes.
import {parentPort,workerData} from "node:worker_threads";
const state=workerData?.relayParserExitBarrier;
if(!(state instanceof SharedArrayBuffer))throw Error("parser fault barrier missing");
const gate=new Int32Array(state);
// Wrap registration instead of installing an early message listener: an early
// listener could consume the first request before worker.mjs finishes importing.
const addListener=parentPort.on;
parentPort.on=function(event,listener){
  if(event!=="message")return addListener.call(this,event,listener);
  return addListener.call(this,event,function(message){
    if(Atomics.compareExchange(gate,0,1,0)===1){
      Atomics.store(gate,1,message.requestId);
      // Only the parser thread waits; the Full host event loop and Core remain live.
      Atomics.wait(gate,2,0,10000);
      process.exit(73);
    }
    return listener.call(this,message);
  });
};
