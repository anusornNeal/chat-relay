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
  let data = new Map(), queue = Promise.resolve();
  const api = map => ({
    async get(key) { return structuredClone(map.get(key)); },
    async put(key, value) {
      for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) map.set(k, structuredClone(v));
    },
    async delete(key) {
      const keys = Array.isArray(key) ? key : [key];
      assert.ok(keys.length <= 128, "DO delete batch exceeds 128 keys");
      for (const k of keys) map.delete(k);
    },
    async list({ prefix }) {
      return new Map([...map].filter(([k]) => k.startsWith(prefix)).map(([k,v])=>[k,structuredClone(v)]));
    },
  });
  const storage = {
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
  return { storage, call };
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

test("revocation handles more than 128 session keys without touching other users", async () => {
  const { storage,call } = makeRegistry();
  for(let i=0;i<260;i++) await storage.put("us:"+i,{userId:"fixture"});
  await storage.put("us:other",{userId:"other"});
  const result = await call("/sessions/revoke-user",{userId:"fixture"});
  assert.equal(result.status,200);
  assert.equal(result.revoked,260);
  assert.deepEqual([...await storage.list({prefix:"us:"})],[["us:other",{userId:"other"}]]);
});
