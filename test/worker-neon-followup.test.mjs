import test, {before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {build} from "esbuild";
const repo=fileURLToPath(new URL("../",import.meta.url));
let dir,mod;
before(async()=>{
  await fs.mkdir(path.join(repo,".workspace"),{recursive:true});
  dir=await fs.mkdtemp(path.join(repo,".workspace","neon-worker-"));
  const bundle=await build({stdin:{contents:'export { Relay, default as worker } from "./src/index"; export { protectBrowserResponse, safeDecodeURIComponent } from "./src/browser-security"; export { googleLoginSuccessPage } from "./src/google-auth";',resolveDir:repo,sourcefile:"neon-worker-fixture.ts"},bundle:true,format:"esm",platform:"node",packages:"external",write:false,plugins:[{name:"cloudflare-stub",setup(b){b.onResolve({filter:/^cloudflare:workers$/},()=>({path:"stub",namespace:"stub"}));b.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }"}));}}]});
  const file=path.join(dir,"worker.mjs");await fs.writeFile(file,bundle.outputFiles[0].text);mod=await import(pathToFileURL(file).href);
});
after(async()=>{if(dir)await fs.rm(dir,{recursive:true,force:true});});
function fixture(t) {
  const db=new DatabaseSync(":memory:"),kv=new Map();t.after(()=>db.close());
  let alarm=null,lists=0,closeCode=null;
  const socket={deserializeAttachment:()=>({connectionGeneration:1,lastSeenAt:Date.now()}),close(code){closeCode=code;},send(){}};
  const storage={
    sql:{exec(statement,...args){
      const query=db.prepare(statement);
      const bindings=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v);
      if(query.columns().length)return{toArray:()=>query.all(...bindings)};
      query.run(...bindings);return{toArray:()=>[]};
    }},
    get:async k=>kv.get(k),put:async(k,v)=>kv.set(k,v),
    delete:async k=>{for(const key of Array.isArray(k)?k:[k])kv.delete(key);},
    list:async({prefix})=>{lists++;return new Map([...kv].filter(([k])=>k.startsWith(prefix)));},
    getAlarm:async()=>alarm,setAlarm:async v=>{alarm=v;},deleteAlarm:async()=>{alarm=null;},
  };
  const relay=new mod.Relay({storage,getWebSockets:()=>[socket],waitUntil(){}},{});
  function pending(id,maxResponseBytes){
    return new Promise(resolve=>relay.pending.set(id,{resolve,timeout:setTimeout(()=>{},5000),startedAt:Date.now(),maxResponseBytes}));
  }
  return{db,kv,relay,socket,pending,get closeCode(){return closeCode;},get lists(){return lists;}};
}
test("response caps use parsed request ID independent of property order",async t=>{
  const f=fixture(t);
  const large={ok:true,data:"a".repeat(100000)};
  const a=f.pending("screenshot",3*1024*1024);
  f.relay.webSocketMessage(f.socket,JSON.stringify({payload:large,requestId:"screenshot"}));
  assert.equal((await a).status,200);
  const b=f.pending("normal",64*1024);
  f.relay.webSocketMessage(f.socket,JSON.stringify({payload:large,requestId:"normal"}));
  const denied=await b;assert.equal(denied.status,502);assert.equal((await denied.json()).error,"agent_response_too_large");
  const c=f.pending("pending",64*1024);
  f.relay.webSocketMessage(f.socket,"x".repeat(3*1024*1024+1));
  assert.equal((await c).status,502);assert.equal(f.closeCode,1009);
});
test("malformed internal relay requests are client errors",async t=>{
  const f=fixture(t);
  const response=await f.relay.fetch(new Request("https://relay.internal/relay",{method:"POST",body:"{"}));
  assert.equal(response.status,400);
});
test("artifact count is bounded, expired rows reclaim capacity and legacy sweeps stop",async t=>{
  const f=fixture(t);
  const add=()=>f.relay.fetch(new Request("https://relay.internal/temp-artifact",{method:"POST",body:JSON.stringify({data:"YQ==",mimeType:"text/plain; charset=utf-8"})}));
  const responses=await Promise.all(Array.from({length:64},add));
  assert(responses.every(r=>r.ok));assert.equal((await add()).status,429);
  f.db.exec("UPDATE relay_temp_artifact_v3 SET expires_at=0");
  assert.equal((await add()).status,200);
  await f.relay.alarm();assert.equal(f.lists,2);
  await f.relay.alarm();assert.equal(f.lists,2);
});
test("artifact byte cap includes all screenshot chunks",async t=>{
  const f=fixture(t);
  const insert=f.db.prepare("INSERT INTO relay_temp_artifact_v3(token,part,kind,mime_type,data,filename,expires_at) VALUES(?,0,'shot','image/jpeg',?,NULL,?)");
  for(let i=0;i<16;i++)insert.run(String(i).padStart(32,"0"),Buffer.alloc(1024*1024),Date.now()+60000);
  const result=await f.relay.fetch(new Request("https://relay.internal/temp-shot",{method:"POST",body:JSON.stringify({data:"YQ==",mimeType:"image/jpeg"})}));
  assert.equal(result.status,429);
});
test("registered recovery callback remains permitted by CSP",async()=>{
  const origin="https://relay.example", redirect="https://client.example/callback";
  const params=new URLSearchParams({client_id:"fixture",redirect_uri:redirect,response_type:"code",code_challenge:"a".repeat(43),code_challenge_method:"S256",resource:origin+"/mcp",scope:"mcp"});
  const registry={idFromName:v=>v,get:()=>({fetch:async()=>Response.json({client:{clientId:"fixture",clientName:"Fixture",redirectUris:[redirect]}})})};
  const res=await mod.worker.fetch(new Request(origin+"/authorize?"+params),{REGISTRY:registry},{waitUntil(){}});
  assert.equal(res.status,200);
  assert.ok(res.headers.get("content-security-policy").includes("form-action 'self' https://client.example;"));
});
test("device approval page and all form error responses permit only the fixed Google origin",async()=>{
  const origin="https://relay.example";
  const env={GOOGLE_CLIENT_ID:"fixture",GOOGLE_CLIENT_SECRET:"fixture-secret",
    REGISTRY:{idFromName:v=>v,get:()=>({fetch:async()=>Response.json({error:"device_code_not_found"},{status:404})})}};
  const fetchPage=(path,init)=>mod.worker.fetch(new Request(origin+path,init),env,{waitUntil(){}});
  for(const res of [
    await fetchPage("/device?user_code=ABCD-EFGH"),
    await fetchPage("/auth/device/approve",{method:"POST",headers:{origin,"content-type":"application/json"},body:"{}"}),
    await fetchPage("/auth/device/approve",{method:"POST",headers:{origin},body:new URLSearchParams({userCode:"ABCD-EFGH"})}),
  ]){
    assert.ok([200,400,404].includes(res.status));
    assert.match(await res.text(),/action="\/auth\/device\/approve"/);
    assert.equal(res.headers.get("content-security-policy").split("; ").find(x=>x.startsWith("form-action")), "form-action 'self' https://accounts.google.com");
    assert.equal(res.headers.get("referrer-policy"),"same-origin");
  }
});
test("malformed OAuth form requests fail closed with 400 before registry access",async()=>{
  for(const endpoint of ["/authorize","/token"]){
    for(const type of ["application/json","multipart/form-data; boundary=missing"]){
      const res=await mod.worker.fetch(new Request("https://relay.example"+endpoint,{method:"POST",headers:{"content-type":type},body:"{"}),{REGISTRY:{idFromName(){throw Error("unexpected registry access");}}},{waitUntil(){}});
      assert.equal(res.status,400);
      assert.equal((await res.json()).error,"invalid_request");
      assert.equal(res.headers.get("cache-control"),"no-store");
    }
  }
});
test("browser policy prevents framing and preserves nonce-protected Google completion",async()=>{
  const req=new Request("https://relay.example/dashboard/");
  const res=await mod.worker.fetch(req,{ASSETS:{fetch:async()=>new Response("<html></html>",{headers:{"content-type":"text/html"}})}},{waitUntil(){}});
  assert.equal(res.headers.get("x-frame-options"),"DENY");
  assert.match(res.headers.get("content-security-policy"),/frame-ancestors 'none'/);
  assert.match(res.headers.get("content-security-policy"),/wss:\/\/relay\.example/);
  assert.equal(res.headers.get("referrer-policy"),"no-referrer");
  assert(mod.safeDecodeURIComponent("%FF")===null);
  const signed=mod.protectBrowserResponse(mod.googleLoginSuccessPage("</script>","chat_relay_admin=fixture; HttpOnly"),req);
  const body=await signed.text();
  const nonce=/nonce="([^"]+)"/.exec(body)[1];
  assert(signed.headers.get("content-security-policy").includes("'nonce-"+nonce+"'"));
  assert(body.includes("\\u003c/script>"));assert(!body.includes('"</script>"'));
  assert(signed.headers.get("set-cookie").includes("chat_relay_admin=fixture"));
});
