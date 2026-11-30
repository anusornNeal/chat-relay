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

test("post-change impact reports shared-to-legacy import change, ignores line moves and stale observations",()=>{
 const shared=file("shared/Rules.ts","export const rule=1"),legacy=file("legacy/Rules.ts","export const rule=2"),same=file("src/util.ts","export const helper=1");
 const b={...base,files:[file("src/a.ts","old"),shared,legacy,same]},c={...current,files:[file("src/a.ts","new"),shared,legacy,same]};
 const edge=(view,specifier,to,line=1,sourceFingerprint=view.files[0].fingerprint)=>({from:"src/a.ts",specifier,to,candidates:to?[to]:[],resolution:to?"relative-path":"unresolved",source:{path:"src/a.ts",fingerprint:sourceFingerprint,line,column:1}});
 const before={...graph(b,[]),edges:[edge(b,"../shared/Rules","shared/Rules.ts"),edge(b,"./util","src/util.ts",2)]};
 const after={...graph(c,[]),edges:[edge(c,"../legacy/Rules","legacy/Rules.ts"),edge(c,"./util","src/util.ts",8),edge(c,"missing",null),edge(c,"stale",null,3,fp("stale"))]};
 const result=analyzeImpact({...args,base:b,current:c,baseGraph:before,currentGraph:after}).observedImportChanges;
 assert.equal(result.state,"observed-only");
 assert.equal(result.added,2);assert.equal(result.removed,1);
 assert.ok(result.changes.some(x=>x.kind==="added"&&x.targets.includes("legacy/Rules.ts")));
 assert.ok(result.changes.some(x=>x.kind==="removed-from-observations"&&x.targets.includes("shared/Rules.ts")));
 assert.ok(result.changes.some(x=>x.specifier==="missing"&&x.resolution==="unresolved"));
 assert.ok(!result.changes.some(x=>["stale","./util"].includes(x.specifier)));
 assert.equal(analyzeImpact({...args,base:b,current:c,baseGraph:before,currentGraph:{...after,state:"stale"}}).observedImportChanges,undefined);
 assert.equal(analyzeImpact({...args,base:b,current:c,baseGraph:before,currentGraph:after,proposedPaths:["src/a.ts"]}).observedImportChanges,undefined);
 const dense={...after,edges:Array.from({length:30},(_,i)=>edge(c,"pkg-"+i+"-"+"x".repeat(300),null))};
 const bounded=analyzeImpact({...args,base:b,current:c,baseGraph:before,currentGraph:dense});
 assert.equal(bounded.observedImportChanges.truncated,true);
 assert.equal(bounded.truncated,true);
 assert.ok(Buffer.byteLength(JSON.stringify(bounded.observedImportChanges))<=4096);
 assert.deepEqual(bounded.mandatoryChecks,args.mandatoryChecks);
});
