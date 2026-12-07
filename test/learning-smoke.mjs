import assert from "node:assert/strict";
import { build } from "esbuild";
import fs from "node:fs";

const bundled = await build({
  stdin: { contents: 'export { Learning } from "./src/learning";', resolveDir: process.cwd() },
  bundle: true, write: false, format: "esm", platform: "neutral",
  plugins: [{
    name: "host",
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "host", namespace: "host" }));
      b.onLoad({ filter: /.*/, namespace: "host" }, () => ({
        contents: "export class DurableObject { constructor(ctx, env) { this.ctx=ctx; this.env=env; } }",
      }));
    },
  }],
});
const { Learning } = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));

class Cursor {
  constructor(rows=[]) { this.rows=rows; }
  toArray() { return this.rows.map((r) => structuredClone(r)); }
}

class FakeSql {
  constructor({ legacy = false, rows = [] } = {}) {
    this.columns = new Set([
      "id",
      ...(legacy ? [] : ["memory_key"]),
      "kind",
      "scope",
      "scope_key",
      "content",
      "confidence",
      "positive_feedback",
      "negative_feedback",
      "created_at",
      "updated_at",
    ]);
    this.rows = new Map(rows.map((row) => [row.id, structuredClone(row)]));
    this.activity = [];
    this.mutations = 0;
    this.activityMutations = 0;
    this.privateSchemaReady = false;
    this.projectMigrationReads = 0;
  }

  exec(sql, ...args) {
    const q = sql.replace(/\s+/g, " ").trim();

    if (q === "SELECT name FROM sqlite_master WHERE type='table' AND name=?" && args[0] === "learning_private_schema_v1") {
      return new Cursor(this.privateSchemaReady ? [{ name: args[0] }] : []);
    }
    if (q.startsWith("CREATE TABLE IF NOT EXISTS learning_private_schema_v1 ")) {
      this.privateSchemaReady = true;
      return new Cursor();
    }
    if (q.startsWith("CREATE TABLE")) return new Cursor();
    if (q.startsWith("SELECT project_key FROM learning_project_alias_v1")) return new Cursor();
    if (q.startsWith("SELECT alias_key, project_key FROM learning_project_alias_v1")) return new Cursor();
    if (q.startsWith("CREATE INDEX")) return new Cursor();
    // Learn Index trigger behavior is covered by real SQLite integration tests.
    // This in-memory FakeSql only tests the existing Learn API behavior.
    if (q.startsWith("CREATE TRIGGER")) return new Cursor();
    if (q.startsWith("SELECT version FROM learning_metadata_index_meta_v1")) {
      return new Cursor([{ version: 3 }]);
    }

    if (q.startsWith("SELECT version FROM learning_lifecycle_meta_v1")) return new Cursor([{ version: 1 }]);
    if (q.startsWith("PRAGMA table_info(learning_metadata_index_v1)")) {
      return new Cursor(["content_preview", "phase_mask"].map((name) => ({ name })));
    }
    if (q.startsWith("PRAGMA table_info")) {
      return new Cursor([...this.columns].map((name, index) => ({ cid: index, name })));
    }

    if (q.startsWith("ALTER TABLE learning_memory_v1 ADD COLUMN memory_key TEXT")) {
      this.columns.add("memory_key");
      for (const row of this.rows.values()) {
        if (!Object.prototype.hasOwnProperty.call(row, "memory_key")) row.memory_key = null;
      }
      return new Cursor();
    }

    if (q.startsWith("ALTER TABLE learning_memory_v1 ADD COLUMN usage_")) {
      const column = q.match(/^ALTER TABLE learning_memory_v1 ADD COLUMN (usage_[a-z_]+)/)?.[1];
      if (!column) throw new Error("Invalid usage column");
      this.columns.add(column);
      for (const row of this.rows.values()) row[column] = column.startsWith("usage_last_") ? null : 0;
      return new Cursor();
    }

    if (q.startsWith("SELECT id, scope_key FROM learning_memory_v1 WHERE scope = 'project' AND scope_key IS NOT NULL LIMIT ?")) {
      this.projectMigrationReads++;
      return new Cursor([...this.rows.values()]
        .filter((r) => r.scope === "project" && r.scope_key != null)
        .slice(0, Number(args[0]))
        .map((r) => ({ id: r.id, scope_key: r.scope_key })));
    }

    if (q.startsWith("UPDATE learning_memory_v1 SET scope_key = ? WHERE id = ?")) {
      const [scopeKey, id] = args;
      const row = this.rows.get(id);
      if (row) { row.scope_key = scopeKey; this.mutations++; }
      return new Cursor();
    }

    if (q.startsWith("SELECT id FROM learning_memory_v1 WHERE memory_key IS NULL")) {
      return new Cursor([...this.rows.values()].filter((row) => row.memory_key == null).map((row) => ({ id: row.id })));
    }

    if (q.startsWith("UPDATE learning_memory_v1 SET memory_key = ? WHERE id = ?")) {
      const [memoryKey,id]=args;
      const row=this.rows.get(id);
      if (row) { row.memory_key=memoryKey; this.mutations++; }
      return new Cursor();
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE kind = ? AND scope = ? AND scope_key IS NULL AND memory_key = ? LIMIT 1")) {
      const [kind,scope,key]=args;
      const row=[...this.rows.values()].find((r)=>r.kind===kind && r.scope===scope && r.scope_key==null && r.memory_key===key);
      return new Cursor(row ? [row] : []);
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE kind = ? AND scope = ? AND scope_key = ? AND memory_key = ? LIMIT 1")) {
      const [kind,scope,scopeKey,key]=args;
      const row=[...this.rows.values()].find((r)=>r.kind===kind && r.scope===scope && r.scope_key===scopeKey && r.memory_key===key);
      return new Cursor(row ? [row] : []);
    }

    if (q.startsWith("SELECT COUNT(*) AS count FROM learning_memory_v1")) {
      return new Cursor([{ count: this.rows.size }]);
    }

    if (q.startsWith("INSERT INTO learning_memory_v1")) {
      const [id,key,kind,scope,scopeKey,content,confidence,positiveFeedback,negativeFeedback,createdAt,updatedAt]=args;
      const old=this.rows.get(id);
      this.rows.set(id,{
        id,
        memory_key:key,
        kind,
        scope,
        scope_key:scopeKey,
        content,
        confidence,
        positive_feedback:old?.positive_feedback ?? positiveFeedback ?? 0,
        negative_feedback:old?.negative_feedback ?? negativeFeedback ?? 0,
        created_at:old?.created_at ?? createdAt,
        updated_at:updatedAt,
      });
      this.mutations++;
      return new Cursor();
    }

    if (q.startsWith("INSERT INTO learning_activity_v1")) {
      const [eventId,memoryId,changeType,memoryKey,kind,scope,scopeKey,summary,confidence,previousConfidence,createdAt]=args;
      this.activity.push({
        event_id:eventId,
        memory_id:memoryId,
        change_type:changeType,
        memory_key:memoryKey,
        kind,
        scope,
        scope_key:scopeKey,
        summary,
        confidence,
        previous_confidence:previousConfidence,
        created_at:createdAt,
      });
      this.activityMutations++;
      return new Cursor();
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE id = ?")) {
      const row=this.rows.get(args[0]);
      return new Cursor(row ? [row] : []);
    }

    if (q.startsWith("SELECT id FROM learning_memory_v1 WHERE id = ?")) {
      return new Cursor(this.rows.has(args[0]) ? [{id:args[0]}] : []);
    }

    if (q.startsWith("DELETE FROM learning_memory_v1 WHERE id = ?")) {
      if (this.rows.delete(args[0])) this.mutations++;
      return new Cursor();
    }

    if (q.startsWith("UPDATE learning_memory_v1 SET positive_feedback = ?, negative_feedback = ?, updated_at = ? WHERE id = ?")) {
      const [positiveFeedback,negativeFeedback,updatedAt,id]=args;
      const row=this.rows.get(id);
      if (row) {
        row.positive_feedback=Number(positiveFeedback);
        row.negative_feedback=Number(negativeFeedback);
        row.updated_at=updatedAt;
        this.mutations++;
      }
      return new Cursor();
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE kind = ? AND scope = ? AND scope_key = ? ORDER BY updated_at DESC, id ASC LIMIT ?")) {
      const [kind,scope,scopeKey,limitRaw]=args;
      const limit=Number(limitRaw);
      return new Cursor([...this.rows.values()]
        .filter((r)=>r.kind===kind && r.scope===scope && r.scope_key===scopeKey)
        .sort((a,b)=> b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .slice(0,limit));
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE scope = ? AND scope_key IS NULL AND kind = ? ORDER BY confidence DESC")) {
      const [scope,kind,limitRaw]=args;
      const limit=Number(limitRaw);
      return new Cursor([...this.rows.values()]
        .filter((r)=>r.scope===scope && r.scope_key==null && r.kind===kind)
        .sort((a,b)=> b.confidence-a.confidence || b.positive_feedback-a.positive_feedback || a.negative_feedback-b.negative_feedback || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .slice(0,limit));
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE scope = ? AND scope_key = ? AND kind = ? ORDER BY confidence DESC")) {
      const [scope,scopeKey,kind,limitRaw]=args;
      const limit=Number(limitRaw);
      return new Cursor([...this.rows.values()]
        .filter((r)=>r.scope===scope && r.scope_key===scopeKey && r.kind===kind)
        .sort((a,b)=> b.confidence-a.confidence || b.positive_feedback-a.positive_feedback || a.negative_feedback-b.negative_feedback || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .slice(0,limit));
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 ORDER BY updated_at DESC, id ASC LIMIT ?")) {
      const limit=Number(args[0]);
      return new Cursor([...this.rows.values()]
        .sort((a,b)=> b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .slice(0,limit));
    }

    if (q.startsWith("SELECT * FROM learning_activity_v1 ORDER BY created_at DESC, event_id ASC LIMIT ?")) {
      const limit=Number(args[0]);
      return new Cursor([...this.activity]
        .sort((a,b)=> b.created_at.localeCompare(a.created_at) || a.event_id.localeCompare(b.event_id))
        .slice(0,limit));
    }

    if (q.startsWith("SELECT * FROM learning_memory_v1 WHERE (")) {
      const hasKind=q.includes(" AND kind = ?");
      const limit=Number(args.at(-1));
      const kind=hasKind ? String(args.at(-2)) : null;
      const scopeArgs=args.slice(0, hasKind ? -2 : -1);
      let i=0;
      const wanted=[];
      const clauses=(q.match(/\(scope = \? AND scope_key (?:IS NULL|= \?)\)/g) ?? []);
      for (const clause of clauses) {
        const scope=String(scopeArgs[i++]);
        const scopeKey=clause.includes("IS NULL") ? null : String(scopeArgs[i++]);
        wanted.push({scope,scopeKey});
      }
      const rows=[...this.rows.values()]
        .filter((r)=>wanted.some((w)=>r.scope===w.scope && (w.scopeKey===null ? r.scope_key===null : r.scope_key===w.scopeKey)))
        .filter((r)=>!kind || r.kind===kind)
        .sort((a,b)=> b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .slice(0,limit);
      return new Cursor(rows);
    }

    throw new Error("Unhandled SQL: "+q);
  }
}

function fixture(options) {
  const sql=new FakeSql(options);
  const instance=new Learning({storage:{sql}}, {});
  const call=async(path, body)=>{
    const response=await instance.fetch(new Request("https://learning.internal"+path,{
      method:"POST",
      headers:{"content-type":"application/json"},
      body:JSON.stringify(body),
    }));
    return {status:response.status,...await response.json()};
  };
  return {sql,call};
}

const a=fixture();
const b=fixture();

const put=await a.call("/put",{key:"concise",kind:"preference",scope:"global",content:"Prefer concise responses",confidence:95});
assert.equal(put.status,200);
assert.equal(put.item.key,"concise");
assert.match(put.item.id,/^mem_[a-f0-9]{64}$/);
assert.equal(a.sql.mutations,1,"one changed put should write one memory row");
assert.equal(a.sql.activityMutations,0,"Learn mutations must not persist activity rows");
const id=put.item.id;

const duplicate=await a.call("/put",{key:"concise",kind:"preference",scope:"global",content:"Prefer concise responses",confidence:95});
assert.equal(duplicate.changed,false,"identical automatic learning must be a no-op");
assert.equal(a.sql.mutations,1,"duplicate learn must not write memory");
assert.equal(a.sql.activityMutations,0,"duplicate learn must not append activity");

const profile=await a.call("/profile",{limit:100});
assert.equal(profile.summary.total,1);
assert.equal(profile.activity,undefined,"profile should not read or expose activity history");

const aGlobal=await a.call("/get",{scopes:[{scope:"global"}]});
assert.equal(aGlobal.items.length,1);
assert.equal(aGlobal.items[0].content,"Prefer concise responses");
assert.equal(a.sql.mutations,1,"reads must not mutate memory storage");
assert.equal(a.sql.activityMutations,0,"reads must not mutate activity storage");

const bGuess=await b.call("/feedback",{id,value:"positive"});
assert.equal(bGuess.status,404,"another account instance must not access guessed ids");
assert.equal((await b.call("/get",{scopes:[{scope:"global"}]})).items.length,0);

const relayContext=await a.call("/put",{key:"relay-root",kind:"project_context",scope:"project",scopeKey:"chat-relay",content:"Repository root is the chat-relay worktree"});
assert.match(relayContext.item.key,/^project-context:/,"project context writes must canonicalize immediately");
await a.call("/put",{key:"desktop",kind:"agent_context",scope:"agent",scopeKey:"desktop-a",content:"Primary Windows agent"});
const combined=await a.call("/get",{scopes:[{scope:"global"},{scope:"project",scopeKey:"chat-relay"}],limit:10});
assert.equal(combined.items.length,2);
assert.ok(combined.items.every((x)=>x.scope==="global" || x.scopeKey==="chat-relay"));

await a.call("/put",{key:"workflow-a",kind:"workflow",scope:"project",scopeKey:"chat-relay",content:"Implement then test",confidence:90});
await a.call("/put",{key:"workflow-b",kind:"workflow",scope:"project",scopeKey:"chat-relay",content:"Review before merge",confidence:99});
await a.call("/put",{key:"coding-a",kind:"coding_style",scope:"project",scopeKey:"chat-relay",content:"Prefer small focused patches",confidence:95});
await a.call("/put",{key:"coding-b",kind:"coding_style",scope:"project",scopeKey:"chat-relay",content:"Keep functions bounded",confidence:80});
const balanced=await a.call("/get",{scopes:[{scope:"project",scopeKey:"chat-relay"}],perKind:1,limit:10});
assert.equal(balanced.strategy,"balanced-kind");
assert.equal(balanced.perKind,1);
assert.equal(balanced.items.filter((x)=>x.kind==="workflow").length,1);
assert.equal(balanced.items.find((x)=>x.kind==="workflow")?.key,"workflow-b");
assert.equal(balanced.items.filter((x)=>x.kind==="coding_style").length,1);
assert.equal(balanced.items.find((x)=>x.kind==="coding_style")?.key,"coding-a");

const flowPath = "C:/Users/tatar/Projects/flowly";
const seeded = (id, key, kind, scopeKey, content, feedback = 0) => ({
  id, memory_key: key, kind, scope: "project", scope_key: scopeKey, content,
  confidence: 97, positive_feedback: feedback, negative_feedback: 0,
  created_at: "2026-10-01T00:00:00.000Z", updated_at: "2026-10-02T00:00:00.000Z",
});
const duplicateProject = fixture({rows: [
  seeded("legacy-path-id", "parallel-flow", "workflow", flowPath, "Use parallel tasks", 1),
  seeded("existing-name-id", "visual-qa", "workflow", "flowly", "QA requires explicit verdict"),
  seeded("nested-repo-id", "android-only", "workflow", "C:/Users/tatar/Projects/buddy/android", "Separate nested repository"),
]});
const canonical = await duplicateProject.call("/get", {scopes:[{scope:"project",scopeKey:"flowly"}],limit:10});
assert.equal(duplicateProject.sql.mutations, 1, "cold-start migration must only update legacy path scope");
assert.equal(duplicateProject.sql.rows.get("legacy-path-id").scope_key, "flowly");
assert.equal(duplicateProject.sql.rows.get("legacy-path-id").positive_feedback, 1, "migration preserves feedback");
const byPath = await duplicateProject.call("/get", {scopes:[{scope:"project",scopeKey:flowPath.replaceAll("/", "\\")}],limit:10});
assert.deepEqual(canonical.items.map(x=>x.id).sort(), ["existing-name-id", "legacy-path-id"]);
assert.deepEqual(byPath.items.map(x=>x.id).sort(), canonical.items.map(x=>x.id).sort());
assert.equal((await duplicateProject.call("/profile",{limit:100})).items.filter(x=>x.scopeKey==="flowly").length,2,
  "dashboard should display one Flowly group with both memories");
const oldIdWrite = await duplicateProject.call("/put", {key:"parallel-flow",kind:"workflow",scope:"project",scopeKey:flowPath,content:"Use parallel tasks",confidence:97});
assert.equal(oldIdWrite.changed,false,"path alias must not create or rewrite a duplicate");
assert.equal(oldIdWrite.item.id,"legacy-path-id","old memory IDs stay addressable");
assert.equal(duplicateProject.sql.mutations,1,"repeat get/profile/put must not add writes");
assert.equal((await duplicateProject.call("/feedback",{id:"legacy-path-id",value:"negative"})).item.negativeFeedback,1);
assert.equal((await duplicateProject.call("/get",{scopes:[{scope:"project",scopeKey:"C:/Users/tatar/Projects/buddy/android"}]})).items.length,1,
  "nested project paths must not be collapsed into the containing folder");
const beforeRestart=duplicateProject.sql.mutations;
const restartedLearning = new Learning({storage:{sql:duplicateProject.sql}}, {});
const restartResponse = await restartedLearning.fetch(new Request("https://learning.internal/profile", {
  method: "POST", body: JSON.stringify({limit: 100}),
}));
assert.equal(restartResponse.status, 200);
assert.equal(duplicateProject.sql.projectMigrationReads, 1, "an initialized database must skip the project migration scan after restart");
assert.equal(duplicateProject.sql.mutations,beforeRestart,"cold-start migration is idempotent");
const brandNew=await duplicateProject.call("/put",{key:"new-flow",kind:"workflow",scope:"project",scopeKey:flowPath,content:"A new workflow"});
assert.equal(brandNew.item.scopeKey,"flowly","new writes use canonical project identity");
assert.equal((await duplicateProject.call("/get",{scopes:[{scope:"project",scopeKey:"flowly"}]})).items.length,3);

const migratedContext = fixture({rows:[
  seeded("old-context-id", "project-context:ux", "project_context", flowPath,
    "- [flowly-ux] Preserve project UX guidance", 1),
]});
const contextResult = await migratedContext.call("/put",{
  key:"flowly-ux",kind:"project_context",scope:"project",scopeKey:"flowly",
  content:"Preserve project UX guidance",confidence:97,
});
assert.equal(contextResult.item.id,"old-context-id",
  "canonical project-context updates must preserve an existing migrated memory ID");
assert.equal(migratedContext.sql.rows.size,1,
  "updating migrated context must not drop existing project context");
assert.equal(migratedContext.sql.rows.get("old-context-id").positive_feedback,1);

const tokenAware=fixture();
const buildContext=await tokenAware.call("/put",{key:"build-release-pipeline",kind:"project_context",scope:"project",scopeKey:"build-project",content:"Build and release conventions for the project",confidence:90});
assert.equal(buildContext.item.key,"project-context:development","short keyword ui must not match inside words like build");

const compact=fixture();
const uxFirst=await compact.call("/put",{key:"tracelocal-map-local-ux",kind:"project_context",scope:"project",scopeKey:"tracelocal",content:"Map Local should use an inline response editor",confidence:98});
assert.equal(uxFirst.item.key,"project-context:ux");
assert.match(uxFirst.item.content,/\[tracelocal-map-local-ux\]/);
assert.equal([...compact.sql.rows.values()].filter((row)=>row.kind==="project_context").length,1);
const uxSecond=await compact.call("/put",{key:"tracelocal-favorite-domain-ux",kind:"project_context",scope:"project",scopeKey:"tracelocal",content:"Favorite domains stay pinned above non-favorites",confidence:97});
assert.equal(uxSecond.item.id,uxFirst.item.id,"same project-context bucket must reuse one canonical memory");
assert.equal(uxSecond.compaction.applied,true);
assert.deepEqual(uxSecond.compaction.groups.find((group)=>group.bucket==="ux").mergedSourceKeys.sort(),["tracelocal-favorite-domain-ux","tracelocal-map-local-ux"].sort());
assert.match(uxSecond.item.content,/\[tracelocal-favorite-domain-ux\]/);
assert.match(uxSecond.item.content,/\[tracelocal-map-local-ux\]/);
assert.equal([...compact.sql.rows.values()].filter((row)=>row.kind==="project_context").length,1,"feature context must not create another stored project-context row");
const compactMutations=compact.sql.mutations;
const uxDuplicate=await compact.call("/put",{key:"tracelocal-favorite-domain-ux",kind:"project_context",scope:"project",scopeKey:"tracelocal",content:"Favorite domains stay pinned above non-favorites",confidence:97});
assert.equal(uxDuplicate.changed,false,"repeating an already compacted project-context fact must be idempotent");
assert.equal(compact.sql.mutations,compactMutations,"idempotent compaction must not write");

const legacyProject=fixture({rows:[
  {id:"legacy-ux-a",memory_key:"tracelocal-map-local-ux",kind:"project_context",scope:"project",scope_key:"tracelocal",content:"Map Local opens inline",confidence:98,positive_feedback:0,negative_feedback:0,created_at:"2026-10-01T00:00:00.000Z",updated_at:"2026-10-01T00:00:00.000Z"},
  {id:"legacy-ux-b",memory_key:"tracelocal-favorite-domain-ux",kind:"project_context",scope:"project",scope_key:"tracelocal",content:"Favorite domains are pinned",confidence:97,positive_feedback:0,negative_feedback:0,created_at:"2026-10-01T00:00:00.000Z",updated_at:"2026-10-02T00:00:00.000Z"},
  {id:"legacy-arch",memory_key:"proxy-architecture",kind:"project_context",scope:"project",scope_key:"tracelocal",content:"Proxy core must remain cross-platform",confidence:99,positive_feedback:0,negative_feedback:0,created_at:"2026-10-01T00:00:00.000Z",updated_at:"2026-10-03T00:00:00.000Z"},
]});
const legacyCompact=await legacyProject.call("/put",{key:"traffic-list-ux",kind:"project_context",scope:"project",scopeKey:"tracelocal",content:"Traffic details should be easy to scan",confidence:96});
assert.equal(legacyCompact.compaction.applied,true);
const compactedRows=[...legacyProject.sql.rows.values()].filter((row)=>row.kind==="project_context"&&row.scope_key==="tracelocal");
assert.ok(compactedRows.length<=2,"legacy fragments should compact into bounded canonical buckets");
assert.ok(compactedRows.every((row)=>row.memory_key.startsWith("project-context:")),"legacy fragment keys must be superseded by canonical keys");
assert.ok(legacyCompact.compaction.removedIds.includes("legacy-ux-a"));
assert.ok(legacyCompact.compaction.removedIds.includes("legacy-ux-b"));

const upsert=await a.call("/put",{key:"concise",kind:"preference",scope:"global",content:"Prefer concise high-level answers",confidence:100});
assert.equal(upsert.item.id,id);
assert.equal((await a.call("/get",{scopes:[{scope:"global"}]})).items[0].content,"Prefer concise high-level answers");

const longScope="โ".repeat(200);
const longA=await a.call("/put",{key:"ก".repeat(159)+"a",kind:"preference",scope:"project",scopeKey:longScope,content:"A"});
const longB=await a.call("/put",{key:"ก".repeat(159)+"b",kind:"preference",scope:"project",scopeKey:longScope,content:"B"});
assert.notEqual(longA.item.id,longB.item.id,"long/unicode memory keys must not collide");
assert.equal(longA.item.id.length,68);
assert.equal(longB.item.id.length,68);

const legacyId="preference|global||concise";
const legacy=fixture({
  legacy:true,
  rows:[{
    id:legacyId,
    kind:"preference",
    scope:"global",
    scope_key:null,
    content:"Legacy concise preference",
    confidence:90,
    positive_feedback:0,
    negative_feedback:0,
    created_at:"2026-10-01T00:00:00.000Z",
    updated_at:"2026-10-01T00:00:00.000Z",
  }],
});
assert.equal((await legacy.call("/profile", {limit: 1})).status, 200);
assert.ok(legacy.sql.columns.has("memory_key"),"legacy schema must add memory_key");
assert.equal(legacy.sql.rows.get(legacyId).memory_key,"concise","legacy id must backfill the original key");
const legacyUpdate=await legacy.call("/put",{key:"concise",kind:"preference",scope:"global",content:"Updated after migration",confidence:100});
assert.equal(legacyUpdate.item.id,legacyId,"migration must preserve legacy id when updating the same memory");
assert.equal(legacy.sql.rows.size,1,"migration update must not duplicate an existing memory");
assert.equal((await legacy.call("/get",{scopes:[{scope:"global"}]})).items[0].key,"concise");

const cappedRows=Array.from({length:512},(_,index)=>({
  id:"mem-seed-"+index,
  memory_key:"seed-"+index,
  kind:"preference",
  scope:"global",
  scope_key:null,
  content:"seed",
  confidence:100,
  positive_feedback:0,
  negative_feedback:0,
  created_at:"2026-10-01T00:00:00.000Z",
  updated_at:"2026-10-01T00:00:00.000Z",
}));
const capped=fixture({rows:cappedRows});
const cappedNew=await capped.call("/put",{key:"new-key",kind:"preference",scope:"global",content:"should reject"});
assert.equal(cappedNew.status,409,"new memories must stop at the per-account cap");
const cappedUpdate=await capped.call("/put",{key:"seed-0",kind:"preference",scope:"global",content:"updated existing"});
assert.equal(cappedUpdate.status,200,"existing memories must remain updatable at the cap");
assert.equal(capped.sql.rows.size,512);

const feedback=await a.call("/feedback",{id,value:"positive"});
assert.equal(feedback.changed,true);
assert.equal(feedback.item.positiveFeedback,1);
assert.equal(feedback.item.negativeFeedback,0);
const mutationsAfterPositive=a.sql.mutations;
const duplicatePositive=await a.call("/feedback",{id,value:"positive"});
assert.equal(duplicatePositive.changed,false,"selecting the same radio state must be idempotent");
assert.equal(a.sql.mutations,mutationsAfterPositive,"duplicate radio state must not write");
const negative=await a.call("/feedback",{id,value:"negative"});
assert.equal(negative.item.positiveFeedback,0,"negative must clear positive state");
assert.equal(negative.item.negativeFeedback,1,"negative must become the exclusive state");

assert.equal((await a.call("/put",{key:"bad",kind:"preference",scope:"project",content:"missing scope key"})).status,400);
assert.equal((await a.call("/put",{key:"bad",kind:"unknown",scope:"global",content:"x"})).status,400);
assert.equal((await a.call("/put",{key:"too-large",kind:"preference",scope:"global",content:"x".repeat(4001)})).status,400);

assert.equal((await a.call("/delete",{id})).deleted,true);
assert.equal((await a.call("/delete",{id})).deleted,false);

const learningSource=fs.readFileSync("src/learning.ts","utf8");
assert.doesNotMatch(learningSource,/learning_activity_v1/,"Learn activity history must not be persisted");
assert.match(learningSource,/PROJECT_CONTEXT_SCAN_LIMIT = 32/,"project-context compaction reads must stay bounded");
assert.match(learningSource,/project-context:|PROJECT_CONTEXT_PREFIX/,"project-context compaction must use canonical buckets");

const worker=fs.readFileSync("src/worker-app.ts","utf8");
const clients=fs.readFileSync("src/do-clients.ts","utf8");
assert.match(worker,/learningStub\(env, user\.id\)/,"Learning DO must be derived only from authenticated user.id");
assert.match(clients,/env\.LEARNING\.get\(env\.LEARNING\.idFromName\(userId\)\)/,"Shared client must preserve account routing");
assert.ok(worker.includes('learningCall(env, user, "/get"'),"Learn reads must call the account Learning DO directly");
for (const path of ["/put","/delete","/feedback"]) {
  assert.ok(worker.includes(`learningMutationCall(env, user, "${path}"`),"Learn mutations must use the mutation wrapper");
}
assert.match(worker,/LEARN_BASELINE_CONTEXT/,"explicit Learn policy must be exposed through the Learn mutation tool descriptions");
assert.match(worker,/publishLearnToolActivity/,"Learn tool calls must publish ephemeral TUI Learn activity");
assert.match(worker,/LEARN_ACTIVITY_TOOLS/,"all explicit Learn tools must share the live activity path");
assert.doesNotMatch(worker,/learning_activity_v1/,"Worker Learn activity must not add persisted history");
assert.match(worker,/prepareLearnContext/,"explicit learn_prepare must have a one-shot preparation path");
for (const tool of ["learn_prepare","learn_get","learn_put","learn_delete","learn_feedback"]) {
  assert.match(worker,new RegExp('"' + tool + '"'));
}

const wrangler=fs.readFileSync("wrangler.jsonc","utf8");
assert.match(wrangler,/"LEARNING"/);
assert.match(wrangler,/"v6"/);

console.log("learning account isolation, migration, and CRUD tests passed");
