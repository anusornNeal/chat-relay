import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Real Chromium navigation against the production Worker handler. The fake
// Google origin is fulfilled by Playwright; no external provider or secrets.
test("device approval navigates to Google after POST, including error-page retry", {timeout:45000},async t=>{
  await fs.mkdir(".workspace",{recursive:true});
  const dir=await fs.mkdtemp(path.resolve(".workspace","browser-auth-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const bundle=await build({stdin:{contents:'export {default as worker} from "./src/index";',resolveDir:process.cwd()},
    bundle:true,format:"esm",platform:"node",packages:"external",write:false,plugins:[{name:"host",setup(b){
      b.onResolve({filter:/^cloudflare:workers$/},()=>({path:"stub",namespace:"stub"}));
      b.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env;}}"}));
    }}]});
  const entry=path.join(dir,"worker.mjs");await fs.writeFile(entry,bundle.outputFiles[0].text);
  const {worker}=await import(pathToFileURL(entry).href);
  let googleHits=0;
  const posts=[];
  const env={GOOGLE_CLIENT_ID:"fixture-client",GOOGLE_CLIENT_SECRET:"fixture-secret",REGISTRY:{
    idFromName:v=>v,get:()=>({fetch:async request=>{
      const url=new URL(request.url),body=await request.json();
      if(url.pathname==="/device/lookup")return body.userCode==="ABCD-EFGH"?Response.json({ok:true}):
        Response.json({error:"device_code_not_found"},{status:404});
      if(url.pathname==="/oauth/google-state/create")return Response.json({ok:true});
      throw Error("unexpected registry route "+url.pathname);
    }})
  }};
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const url=new URL(req.url,origin);
      if(req.method==="POST")posts.push({origin:req.headers.origin,path:url.pathname});
      const request=new Request(url,{method:req.method,headers:req.headers,
        ...(["GET","HEAD"].includes(req.method)?{}:{body:Buffer.concat(chunks)})});
      const response=await worker.fetch(request,env,{waitUntil(p){void p.catch(()=>{});}});
      const headers=Object.fromEntries(response.headers);
      // Negative control: restore only the original restrictive form-action.
      if(url.searchParams.has("negative")){
        headers["content-security-policy"]=headers["content-security-policy"].replace(
          "form-action 'self' https://accounts.google.com","form-action 'self'");
      }
      res.writeHead(response.status,headers);res.end(Buffer.from(await response.arrayBuffer()));
    }catch(e){res.writeHead(500);res.end(String(e));}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,
    // Never resolve an external provider, even if the interception fails.
    args:["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1","--no-proxy-server","--disable-quic","--disable-background-networking"],
    ...(process.env.RELAY_BROWSER_EXECUTABLE?{executablePath:process.env.RELAY_BROWSER_EXECUTABLE}:{})});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  t.after(()=>context.close());
  const page=await context.newPage();
  // Playwright route.continue() can bypass interception for redirects. CDP
  // pauses every new request in the redirect chain before DNS/network access.
  const cdp=await context.newCDPSession(page);
  const googleRequests=[];
  const interceptErrors=[];
  cdp.on("Fetch.requestPaused",event=>{
    void (async()=>{
      const url=new URL(event.request.url);
      if(url.origin===origin){await cdp.send("Fetch.continueRequest",{requestId:event.requestId});return;}
      if(url.origin==="https://accounts.google.com"){
        if(url.pathname!=="/o/oauth2/v2/auth"||event.resourceType!=="Document"){
          await cdp.send("Fetch.fulfillRequest",{requestId:event.requestId,responseCode:204});return;
        }
        googleHits++;googleRequests.push(event.request.headers);
        await cdp.send("Fetch.fulfillRequest",{requestId:event.requestId,responseCode:200,
          responseHeaders:[{name:"Content-Type",value:"text/html"}],
          body:Buffer.from("<h1>Fixture Google login</h1>").toString("base64")});
        return;
      }
      await cdp.send("Fetch.failRequest",{requestId:event.requestId,errorReason:"BlockedByClient"});
    })().catch(error=>interceptErrors.push(error));
  });
  await cdp.send("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}]});
  const submit=()=>page.getByRole("button",{name:"Continue with Google and authorize computer"}).click();
  await page.goto(origin+"/device?user_code=ABCD-EFGH");
  await submit();await page.waitForURL("https://accounts.google.com/**");
  assert.equal(await page.locator("h1").textContent(),"Fixture Google login");
  assert.equal(googleHits,1);
  assert.equal(posts.at(-1).origin,origin);
  await page.goto(origin+"/device?user_code=ZZZZ-ZZZZ");
  await submit();await page.waitForURL(origin+"/auth/device/approve");
  assert.match(await page.locator(".error").textContent(),/not found/i);
  await page.locator("#userCode").fill("ABCD-EFGH");
  await submit();await page.waitForURL("https://accounts.google.com/**");
  assert.equal(await page.locator("h1").textContent(),"Fixture Google login");
  assert.equal(googleHits,2);
  assert.equal(posts.at(-1).origin,origin);
  await page.goto(origin+"/device?negative=1&user_code=ABCD-EFGH");
  const blocked=page.waitForEvent("console",{predicate:msg=>/form-action|content security policy/i.test(msg.text()),timeout:5000});
  await submit().catch(()=>{});
  await blocked;
  assert.equal(googleHits,2,"negative control must not reach the cross-origin target");
  assert.equal(interceptErrors.length,0);
  for(const headers of googleRequests)assert.ok(!Object.keys(headers).some(key=>key.toLowerCase()==="referer"));
});
