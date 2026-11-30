import {Buffer} from "node:buffer";

const TIMEOUT_MS=5000;
const MAX_PENDING=8;
const MAX_TARGET_BYTES=64*1024;
const MAX_MESSAGE_BYTES=256*1024;
const MAX_EXPRESSION_BYTES=32*1024;
const error=code=>new Error("minimal_observer_"+code);

function localPort(value){
  if(typeof value==="string"){
    if(!/^[0-9]{1,5}$/.test(value))throw error("invalid_port");
    value=Number(value);
  }
  if(!Number.isInteger(value)||value<1||value>65535)throw error("invalid_port");
  return value;
}

function isTauriPage(target){
  if(target?.type!=="page"||typeof target.url!=="string")return false;
  let url;try{url=new URL(target.url);}catch{return false;}
  if(url.username||url.password||url.port)return false;
  return (["http:","https:"].includes(url.protocol)&&url.hostname==="tauri.localhost")||
    (url.protocol==="tauri:"&&url.hostname==="localhost");
}

function pageSocket(target,port){
  if(typeof target.id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(target.id)||
    typeof target.webSocketDebuggerUrl!=="string")throw error("invalid_target");
  let url;try{url=new URL(target.webSocketDebuggerUrl);}catch{throw error("invalid_socket");}
  if(url.protocol!=="ws:"||!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||
    Number(url.port||80)!==port||url.username||url.password||url.search||url.hash||
    url.pathname!=="/devtools/page/"+target.id)throw error("nonlocal_or_nonpage_socket");
  // Use the same literal loopback address as discovery, never a metadata-provided host.
  return "ws://127.0.0.1:"+port+url.pathname;
}

async function targets(port,timeoutMs){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
    const response=await fetch("http://127.0.0.1:"+port+"/json/list",{
      redirect:"error",headers:{accept:"application/json"},signal:controller.signal
    });
    if(!response.ok||!response.body)throw error("target_discovery_failed");
    const declared=Number(response.headers.get("content-length"));
    if(Number.isFinite(declared)&&declared>MAX_TARGET_BYTES)throw error("target_list_too_large");
    const chunks=[];let bytes=0;
    for await(const chunk of response.body){
      bytes+=chunk.byteLength;
      if(bytes>MAX_TARGET_BYTES)throw error("target_list_too_large");
      chunks.push(chunk);
    }
    let result;try{result=JSON.parse(Buffer.concat(chunks,bytes).toString("utf8"));}
    catch{throw error("invalid_target_list");}
    if(!Array.isArray(result)||result.length>32)throw error("invalid_target_list");
    return result;
  }finally{clearTimeout(timer);controller.abort();}
}

async function discover(port){
  const deadline=Date.now()+TIMEOUT_MS;
  while(Date.now()<deadline){
    const pages=(await targets(port,Math.max(1,deadline-Date.now()))).filter(isTauriPage);
    if(pages.length>1)throw error("ambiguous_tauri_page");
    if(pages.length===1)return pageSocket(pages[0],port);
    // A newly created owned page can still be about:blank before its Tauri URL loads.
    await new Promise(resolve=>setTimeout(resolve,Math.min(100,Math.max(0,deadline-Date.now()))));
  }
  throw error("tauri_page_unavailable");
}

// QA only: the caller supplies static owned-harness expressions. Even this observer
// adds evaluation/serialization overhead; it is not an unobserved-memory measurement.
// It never enables Network, Debugger, Log, or Runtime event domains.
export async function connectMinimalObserver(port){
  const socket=new WebSocket(await discover(localPort(port)));
  socket.binaryType="arraybuffer";
  const pending=new Map();
  let nextId=0,failure=null,closePromise=null,resolveOpen,rejectOpen,resolveClosed;
  const opened=new Promise((resolve,reject)=>{resolveOpen=resolve;rejectOpen=reject;});
  const closed=new Promise(resolve=>{resolveClosed=resolve;});

  function stop(reason){
    failure??=reason;
    clearTimeout(openTimer);
    rejectOpen(failure);
    for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(failure);}
    pending.clear();
    if(socket.readyState!==WebSocket.CLOSING&&socket.readyState!==WebSocket.CLOSED){
      try{socket.close();}catch{}
    }
  }

  function onOpen(){
    clearTimeout(openTimer);
    if(failure){stop(failure);return;}
    resolveOpen();
  }
  function onError(){stop(error("socket_error"));}
  function onClose(){
    stop(error("socket_closed"));
    socket.removeEventListener("message",onMessage);
    socket.removeEventListener("error",onError);
    socket.removeEventListener("open",onOpen);
    resolveClosed();
  }
  function onMessage(event){
    if(failure)return;
    if(typeof event.data!=="string"||Buffer.byteLength(event.data,"utf8")>MAX_MESSAGE_BYTES){
      stop(error("invalid_or_oversize_message"));return;
    }
    let message;try{message=JSON.parse(event.data);}catch{stop(error("invalid_message"));return;}
    if(!message||typeof message!=="object"||Array.isArray(message)){
      stop(error("invalid_message"));return;
    }
    const entry=pending.get(message.id);
    if(!entry)return; // No domains are enabled; ignore unrelated protocol notifications.
    pending.delete(message.id);clearTimeout(entry.timer);
    if(message.error){entry.reject(error("protocol_error"));return;}
    if(!message.result||typeof message.result!=="object"||Array.isArray(message.result)){
      entry.reject(error("invalid_response"));return;
    }
    entry.resolve(message.result);
  }

  const openTimer=setTimeout(()=>stop(error("connect_timeout")),TIMEOUT_MS);
  socket.addEventListener("open",onOpen,{once:true});
  socket.addEventListener("error",onError);
  socket.addEventListener("close",onClose,{once:true});
  socket.addEventListener("message",onMessage);

  function request(method,params={}){
    if(failure||socket.readyState!==WebSocket.OPEN)return Promise.reject(failure??error("socket_not_open"));
    if(pending.size>=MAX_PENDING)return Promise.reject(error("pending_limit"));
    if(nextId>=Number.MAX_SAFE_INTEGER)return Promise.reject(error("request_id_exhausted"));
    const id=++nextId;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>stop(error("request_timeout")),TIMEOUT_MS);
      pending.set(id,{resolve,reject,timer});
      try{socket.send(JSON.stringify({id,method,params}));}
      catch{stop(error("send_failed"));}
    });
  }

  function close(){
    if(closePromise)return closePromise;
    stop(error("closed"));
    let timer;
    closePromise=Promise.race([
      closed,
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(error("close_timeout")),TIMEOUT_MS);})
    ]).finally(()=>clearTimeout(timer));
    return closePromise;
  }

  try{await opened;}catch(reason){await close().catch(()=>{});throw reason;}

  return {
    async evaluate(expression){
      if(typeof expression!=="string"||!expression.trim()||
        Buffer.byteLength(expression,"utf8")>MAX_EXPRESSION_BYTES)throw error("invalid_expression");
      const reply=await request("Runtime.evaluate",{
        expression,returnByValue:true,awaitPromise:true,silent:true,timeout:TIMEOUT_MS
      });
      if(reply.exceptionDetails){stop(error("evaluation_failed"));throw failure;}
      const value=reply.result;
      if(!value||typeof value!=="object")throw error("invalid_evaluation_result");
      if(value.objectId){
        // Unexpected remote references must not accumulate in a measurement session.
        stop(error("non_value_result"));throw failure;
      }
      if(Object.hasOwn(value,"value"))return value.value;
      if(value.type==="undefined")return undefined;
      switch(value.unserializableValue){
        case "NaN":return NaN;
        case "Infinity":return Infinity;
        case "-Infinity":return -Infinity;
        case "-0":return -0;
      }
      if(typeof value.unserializableValue==="string"&&/^-?[0-9]+n$/.test(value.unserializableValue))
        return BigInt(value.unserializableValue.slice(0,-1));
      throw error("non_value_result");
    },
    async counters(){
      const [heap,dom]=await Promise.all([request("Runtime.getHeapUsage"),request("Memory.getDOMCounters")]);
      return {heap,dom};
    },
    close
  };
}
