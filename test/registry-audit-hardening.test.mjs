import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundled = await build({
  stdin: { contents: 'export { Registry } from "./src/registry";', resolveDir: process.cwd() },
  bundle: true, write: false, format: "esm", platform: "neutral",
  plugins: [{ name: "host", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "host", namespace: "host" }));
    b.onLoad({ filter: /.*/, namespace: "host" }, () => ({ contents:
      "export class DurableObject { constructor(ctx,env) {this.ctx=ctx;this.env=env;} }" }));
  }}],
});
const { Registry } = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));

function makeRegistry() {
  let data = new Map(), queue = Promise.resolve(), alarmAt = null;
  const api = map => ({
    async getAlarm() { return alarmAt; },
    async setAlarm(value) { alarmAt = Number(value); },
    async deleteAlarm() { alarmAt = null; },
    async get(key) { return structuredClone(map.get(key)); },
    async put(key, value) {
      for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) map.set(k, structuredClone(v));
    },
    async delete(key) {
      const keys = Array.isArray(key) ? key : [key];
      assert.ok(keys.length <= 128, "DO delete batch exceeds 128 keys");
      for (const k of keys) map.delete(k);
    },
    async list({ prefix = "", startAfter = "", limit = Infinity } = {}) {
      return new Map([...map].filter(([k]) => k.startsWith(prefix) && k > startAfter)
        .sort(([a],[b])=>a<b?-1:a>b?1:0).slice(0,limit).map(([k,v])=>[k,structuredClone(v)]));
    },
  });
  const storage = {
    getAlarm: () => api(data).getAlarm(),
    setAlarm: value => api(data).setAlarm(value),
    deleteAlarm: () => api(data).deleteAlarm(),
    get: (...args) => api(data).get(...args),
    put: (...args) => api(data).put(...args),
    delete: (...args) => api(data).delete(...args),
    list: (...args) => api(data).list(...args),
    transaction(fn) {
      const result = queue.then(async () => {
        const snapshot = structuredClone(data);
        const output = await fn(api(snapshot));
        data = snapshot;
        return output;
      });
      queue = result.catch(() => {});
      return result;
    },
  };
  const registry = new Registry({ storage }, {});
  async function call(route, body) {
    const response = await registry.fetch(new Request("https://registry.internal" + route,
      { method:"POST", body:JSON.stringify(body) }));
    return { status:response.status, ...(await response.json()) };
  }
  return { storage, call, registry };
}
test("concurrent approved device exchanges issue exactly one session and one agent credential", async () => {
  const { storage, call } = makeRegistry();
  await storage.put({
    "user:fixture": { id:"fixture", name:"Fixture", googleSub:"fixture-sub", enabled:true, createdAt:new Date().toISOString() },
    "device:fixture-hash": { deviceCodeHash:"fixture-hash", userCode:"ABCD-EFGH", agentId:"fixture-agent",
      agentName:"Fixture", status:"approved", userId:"fixture", expiresAt:new Date(Date.now()+60000).toISOString() },
    "device-code:ABCD-EFGH": "fixture-hash",
  });
  const results = await Promise.all(Array.from({length:8}, () => call("/device/exchange",{deviceCodeHash:"fixture-hash"})));
  const successes = results.filter(r => r.status === 200);
  assert.equal(successes.length, 1);
  assert.ok(results.every(r => [200,400].includes(r.status)));
  assert.equal((await storage.list({prefix:"us:"})).size, 1);
  assert.equal((await storage.list({prefix:"at:"})).size, 1);
  assert.equal(await storage.get("device:fixture-hash"), undefined);
  assert.equal(await storage.get("security:revision"), 1);
  // Existing successful CLI session lifetime is not shortened by the fix.
  const expiresIn = Date.parse(successes[0].userTokenExpiresAt)-Date.now();
  assert.ok(expiresIn >= 89 * 24 * 60 * 60 * 1000);
});

test("Google DO state can be consumed only once under concurrent callbacks", async () => {
  const { call } = makeRegistry();
  const state = "s".repeat(43);
  assert.equal((await call("/oauth/google-state/create",{state,nonce:"n".repeat(43),verifier:"v".repeat(64)})).status,200);
  const responses = await Promise.all(Array.from({length:8}, () => call("/oauth/google-state/consume",{state})));
  assert.equal(responses.filter(r => r.status===200).length,1);
});

test("scheduled auth cleanup advances past live pages and preserves unexpired sessions and active rate blocks", async () => {
  const {storage,call,registry}=makeRegistry();
  const live=new Date(Date.now()+90*86400000).toISOString();
  const dead=new Date(Date.now()-3600000).toISOString();
  for(let i=0;i<620;i++) await storage.put("us:a"+String(i).padStart(4,"0"),{expiresAt:live,userId:"live"});
  await storage.put("us:z-expired",{expiresAt:dead,userId:"expired"});
  await storage.put("us:non-expiring",{userId:"legacy"});
  await storage.put("login-attempt:expired",{windowStartedAt:dead,count:3});
  await storage.put("login-attempt:blocked",{windowStartedAt:dead,blockedUntil:live,count:6});
  await storage.put("device:stale",{expiresAt:dead,userCode:"ABCD-EFGH"});
  await storage.put("device-code:ABCD-EFGH","new-device");
  const first=await call("/ops/cleanup",{limit:10});
  assert.equal(first.incomplete,true);
  assert.ok(first.scanned<=512);
  assert.ok(await storage.getAlarm());
  await registry.alarm();
  assert.equal(await storage.get("us:z-expired"),undefined);
  assert.equal(await storage.get("login-attempt:expired"),undefined);
  assert.ok(await storage.get("login-attempt:blocked"));
  assert.equal(await storage.get("device-code:ABCD-EFGH"),"new-device");
  assert.equal(await storage.get("us:a0000").then(x=>x.expiresAt),live);
  assert.ok(await storage.get("us:non-expiring"));
});

test("idle registry schedules the actual next expiry, then rate-limited lookup pulls it forward",async()=>{
  const {storage,call,registry}=makeRegistry();
  const live=Date.now()+90*86400000;
  await storage.put("us:live",{expiresAt:new Date(live).toISOString(),userId:"live"});
  await call("/ops/cleanup",{});
  assert.equal(await storage.getAlarm(),live);
  assert.equal((await call("/device/lookup",{userCode:"ZZZZ-ZZZZ",sourceHash:"fixture"})).status,404);
  assert.ok(await storage.getAlarm()<=Date.now()+86400000);
  assert.ok(await storage.get("device-approve-rate:fixture"));
  await storage.delete(["us:live","device-approve-rate:fixture"]);
  await registry.alarm();
  assert.equal(await storage.getAlarm(),null);
});

test("a new auth record behind a scan cursor gets a bounded follow-up even if the continuation is already scheduled",async()=>{
  const {storage,call,registry}=makeRegistry();
  const expiry=Date.now()+90*86400000;
  for(let i=0;i<520;i++)await storage.put("us:z"+String(i).padStart(4,"0"),{expiresAt:new Date(expiry).toISOString(),userId:"live"});
  const first=await call("/ops/cleanup",{});
  assert.equal(first.incomplete,true);
  // device: precedes us: in the scan. A new device must be revisited
  // even when the existing continuation is already earlier than its expiry.
  const created=await call("/device/start",{deviceCodeHash:"behind",userCode:"ABCD-EFGH",agentId:"fixture-agent",
    agentName:"Fixture",expiresAt:new Date(Date.now()+60000).toISOString(),sourceHash:"fixture"});
  assert.equal(created.status,200);
  const cursor=await storage.get("ops:cleanup:cursor:v1");
  assert.equal(cursor.index,1);
  assert.ok(cursor.rescanAt<=Date.now()+86400000);
  const device=await storage.get("device:behind");
  await storage.put("device:behind",{...device,expiresAt:new Date(Date.now()-1).toISOString()});
  await registry.alarm();
  assert.ok(await storage.get("device:behind"),"continuation must not silently restart the scan");
  assert.ok(await storage.getAlarm()<=Date.now()+86400000);
  assert.equal(await storage.get("ops:cleanup:cursor:v1"),undefined);
  await registry.alarm();
  assert.equal(await storage.get("device:behind"),undefined);
  assert.equal(await storage.get("device-code:ABCD-EFGH"),undefined);
});

test("pending device exchange does not schedule a cleanup alarm; auth failure still does",async()=>{
  const {storage,call}=makeRegistry();
  await storage.put("device:pending",{status:"pending",expiresAt:new Date(Date.now()+60000).toISOString(),userCode:"ABCD-EFGH"});
  assert.equal((await call("/device/exchange",{deviceCodeHash:"pending"})).status,428);
  assert.equal(await storage.getAlarm(),null);
  assert.equal((await call("/admin-session/create",{login:"missing",password:"fixture-password"})).status,401);
  assert.ok(await storage.getAlarm());
  assert.ok(await storage.get("login-attempt:missing"));
});

test("revocation handles more than 128 session keys without touching other users", async () => {
  const { storage,call } = makeRegistry();
  for(let i=0;i<260;i++) await storage.put("us:"+i,{userId:"fixture"});
  await storage.put("us:other",{userId:"other"});
  const result = await call("/sessions/revoke-user",{userId:"fixture"});
  assert.equal(result.status,200);
  assert.equal(result.revoked,260);
  assert.deepEqual([...await storage.list({prefix:"us:"})],[["us:other",{userId:"other"}]]);
});
