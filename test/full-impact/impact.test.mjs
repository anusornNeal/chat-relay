import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {analyzeImpact} from "../../packages/full-runtime/src/intelligence/impact/index.mjs";
const scope={accountId:"a",agentId:"b",projectId:"p",workspaceId:"w"};
const fp=t=>"sha256:"+createHash("sha256").update(t).digest("hex");
const file=(path,content)=>({path,fingerprint:fp(content)});
const base={scope,state:"current",revision:{workspaceId:"w",generation:1,fingerprint:fp("base"),coverage:"complete"},files:[file("src/a.ts","old"),file("src/b.ts","b"),file("test/b.test.ts","test"),file("src/deleted.ts","old")]};
const current={scope,state:"current",revision:{workspaceId:"w",generation:2,fingerprint:fp("current"),coverage:"complete"},files:[file("src/a.ts","dirty"),file("src/b.ts","b"),file("test/b.test.ts","test"),file("src/new.ts","untracked"),file("package.json","changed")]};
function graph(view,rows){return {scope,state:"syntax-only",coverage:"syntax-only",revision:view.revision,edges:rows.map(([from,to])=>({from,to,resolution:"relative-path",source:{path:from,fingerprint:view.files.find(f=>f.path===from).fingerprint,line:1,column:1}})),symbols:[]};}
const baseGraph=graph(base,[["src/b.ts","src/a.ts"],["test/b.test.ts","src/b.ts"],["src/b.ts","src/deleted.ts"]]);
const currentGraph=graph(current,[["src/b.ts","src/a.ts"],["test/b.test.ts","src/b.ts"]]);
const binding={workspaceId:"w",taskSessionId:"task",mode:"shared",workspaceKind:"git",state:"ready"};
const args={scope,binding,base,current,baseGraph,currentGraph,mandatoryChecks:["npm run test:required"]};
test("dirty/untracked/config and deleted baseline consumers; shared attribution remains workspace-wide",()=>{const v=analyzeImpact(args);assert.equal(v.attribution,"workspace-wide");assert.deepEqual(v.changes.map(x=>x.path),["package.json","src/a.ts","src/deleted.ts","src/new.ts"]);assert.ok(v.consumers.some(x=>x.path==="test/b.test.ts"&&x.level===2));assert.ok(v.testCandidates.some(x=>x.path==="test/b.test.ts"));assert.ok(v.riskReasons.some(r=>r.includes("configuration")));assert.deepEqual(v.mandatoryChecks,args.mandatoryChecks);});
test("pre-change proposals and stale graph never imply no impact",()=>{const v=analyzeImpact({...args,proposedPaths:["unknown.ts"],proposedSymbolIds:["missing"],currentGraph:{...currentGraph,state:"stale"}});assert.equal(v.mode,"pre-change");assert.equal(v.coverage,"partial");assert.deepEqual(v.unknownSymbols,["missing"]);assert.match(v.assessment,/insufficient/);assert.ok(v.riskReasons.includes("matching base/current graph unavailable"));});
test("reject foreign revision/workspace and cap traversal without dropping required checks",()=>{assert.throws(()=>analyzeImpact({...args,current:{...current,scope:{...scope,workspaceId:"foreign"}}}),/scope/);const v=analyzeImpact({...args,limits:{maxNodes:4,maxChanges:1}});assert.equal(v.truncated,true);assert.deepEqual(v.mandatoryChecks,args.mandatoryChecks);});
test("stale source and unsupported relations remain explicit, never attribute to chat",()=>{const v=analyzeImpact({...args,binding:{...binding,mode:"isolated"},current:{...current,state:"stale"},currentGraph:null});assert.equal(v.attribution,"isolated-workspace");assert.ok(v.riskReasons.includes("partial or stale file manifest"));assert.equal(v.coverage,"partial");});

test("same-package Android tests are naming candidates even without explicit import edges",()=>{
  const source="app/src/main/kotlin/example/Foo.kt",same="app/src/test/kotlin/example/FooTest.kt",wrong="other/src/test/kotlin/example/FooTest.kt";
  const b={...base,files:[file(source,"old"),file(same,"test"),file(wrong,"test")]};
  const c={...current,files:[file(source,"new"),file(same,"test"),file(wrong,"test")]};
  const v=analyzeImpact({...args,base:b,current:c,baseGraph:graph(b,[]),currentGraph:graph(c,[])});
  assert.deepEqual(v.testCandidates.map(t=>t.path),[same]);
  assert.match(v.testCandidates[0].reason,/no dependency edge inferred/);
  assert.equal(v.consumers.length,0);assert.equal(v.coverage,"partial");
});
