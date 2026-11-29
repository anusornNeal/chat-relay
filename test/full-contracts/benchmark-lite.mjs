// Paired local MCP + real Core agent benchmark. No production credentials/DOs.
import {spawn} from "node:child_process";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {setTimeout as wait} from "node:timers/promises";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {WebSocketServer} from "ws";
import {build} from "esbuild";
import {Client,InMemoryTransport} from "@modelcontextprotocol/client";
import os from "node:os";
const candidate=fileURLToPath(new URL("../../",import.meta.url));
const [baseline,output]=process.argv.slice(2);
if(!baseline||!output)throw Error("usage: node benchmark-lite.mjs <baseline repo> <report.json>");
const base=path.join(baseline,".workspace");
await fs.mkdir(base,{recursive:true});
const root=await fs.mkdtemp(path.join(base,"full-lite-benchmark-"));
const fixture=path.join(root,"fixture.txt");await fs.writeFile(fixture,"fixture");
const wss=new WebSocketServer({host:"127.0.0.1",port:0});await once(wss,"listening");
const pending=new Map();let socket,hello;
wss.on("connection",conn=>{socket=conn;conn.on("message",raw=>{
 const m=JSON.parse(String(raw));
 if(m.control==="agent_hello"){hello=m;return;}
 if(m.control==="agent_heartbeat"){conn.send(JSON.stringify({control:"agent_heartbeat_ack",connectionGeneration:1}));return;}
 const p=pending.get(m.requestId);if(p){pending.delete(m.requestId);clearTimeout(p.timer);p.resolve(m);}
});});
async function load(repo,name){
 const result=await build({stdin:{contents:'export { createMcpServer } from "./src/worker-app";',resolveDir:repo,sourcefile:"benchmark.ts"},bundle:true,format:"esm",platform:"node",packages:"external",write:false,plugins:[{name:"cloudflare-stub",setup(b){b.onResolve({filter:/^cloudflare:workers$/},()=>({path:"stub",namespace:"stub"}));b.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export class DurableObject {}"}));}}]});
 const dest=path.join(root,name+".mjs");await fs.writeFile(dest,result.outputFiles[0].text);
 return (await import(pathToFileURL(dest).href)).createMcpServer;
}
const baselineServer=await load(baseline,"baseline"),candidateServer=await load(candidate,"candidate");
const pct=(a,p)=>[...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1];
async function trial(repo,createMcpServer,name,index){
 hello=null;let child,client;
 let forwarded=0,registry=0,revision=0;
 const user={id:"bench-"+name+"-"+index,email:"fixture@example.invalid",admin:false};
 try{
  child=spawn(process.execPath,[path.join(repo,"agent/local-agent.mjs")],{cwd:repo,env:{...process.env,RELAY_URL:"http://127.0.0.1:"+wss.address().port,AGENT_TOKEN:"fixture-only",AGENT_ID:"bench",ALLOWED_ROOTS:root,TERMINAL_ENABLED:"0",DESKTOP_ENABLED:"0",CHAT_RELAY_UI:"plain",CHAT_RELAY_USAGE_DISABLED:"1",CHAT_RELAY_HOME:root,CHAT_RELAY_FULL_EVENTS:"0"},stdio:"ignore",windowsHide:true});
  for(let i=0;i<150&&!hello&&child.exitCode===null;i++)await wait(30);if(!hello)throw Error("agent_start_failed");
  if(hello.capabilities.some(c=>c.startsWith("full.")))throw Error("unexpected_full_capability");
  const env={USAGE_RECORD_DAILY_BUDGET:0,REGISTRY:{idFromName:n=>n,get:()=>({fetch:async req=>{const route=new URL(req.url).pathname;if(route==="/security/revision"){revision++;return Response.json({revision:1});}if(route!=="/resolve")throw Error(route);registry++;return Response.json({agent:{id:"bench"},scopes:["*"],securityRevision:1});}})},RELAY:{idFromName:n=>n,get:()=>({fetch:async req=>{forwarded++;const {payload}=await req.json();const requestId=randomUUID();const response=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(requestId);reject(Error("timeout"));},4000);pending.set(requestId,{timer,resolve,reject});socket.send(JSON.stringify({requestId,payload}));});return Response.json(response);}})}};
  const [ct,st]=InMemoryTransport.createLinkedPair();client=new Client({name:"lite-bench",version:"1.0.0"});await createMcpServer(env,user,"stat_path").connect(st);await client.connect(ct);
  const call=async()=>{const result=await client.callTool({name:"stat_path",arguments:{agentId:"bench",path:fixture}});if(result.isError)throw Error(JSON.stringify(result));};
  for(let i=0;i<12;i++)await call();
  const prior={forwarded,registry,revision};const times=[];
  for(let i=0;i<100;i++){const at=performance.now();await call();times.push(performance.now()-at);}
  return {name,index,samples:times.length,p50Ms:pct(times,.5),p95Ms:pct(times,.95),forwarded:forwarded-prior.forwarded,registry:registry-prior.registry,revisionChecks:revision-prior.revision};
 }finally{await client?.close();if(child&&child.exitCode===null&&child.signalCode===null){const exited=once(child,"exit");child.kill();await Promise.race([exited,wait(2000)]);}}
}
const report={startedAt:new Date().toISOString(),environment:{platform:process.platform,arch:process.arch,node:process.version,cpu:os.cpus()[0]?.model,method:"ABBA paired 100 local MCP stat calls per trial after 12 warmups; real loopback agent; fixture registry/relay counts, not live cloud or model time; native compile may add contention"},trials:[]};
try{
 for(const [name,index] of [["baseline",1],["candidate",1],["candidate",2],["baseline",2]])report.trials.push(await trial(name==="baseline"?baseline:candidate,name==="baseline"?baselineServer:candidateServer,name,index));
 const b=report.trials.filter(t=>t.name==="baseline"),c=report.trials.filter(t=>t.name==="candidate");
 const avg=(a,k)=>a.reduce((n,t)=>n+t[k],0)/a.length;
 report.meanTrialP95DeltaMs=avg(c,"p95Ms")-avg(b,"p95Ms");
 report.sameRelayCalls=b.every(t=>t.forwarded===100)&&c.every(t=>t.forwarded===100);
 report.sameRegistryCalls=avg(b,"registry")===avg(c,"registry")&&avg(b,"revisionChecks")===avg(c,"revisionChecks");
 report.status="measured";
}catch(e){report.status="failed";report.error=String(e);process.exitCode=1;}
finally{for(const conn of wss.clients)conn.terminate();await new Promise(resolve=>wss.close(resolve));for(const p of pending.values())clearTimeout(p.timer);await fs.rm(root,{recursive:true,force:true});report.endedAt=new Date().toISOString();await fs.writeFile(output,JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
