import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createSymbolGraph} from "../../packages/full-runtime/src/intelligence/graph/index.mjs";
const scope={accountId:"account",agentId:"agent",projectId:"project",workspaceId:"workspace"};
const fingerprint=t=>"sha256:"+createHash("sha256").update(t).digest("hex");
const file=(path,text)=>({path,text,fingerprint:fingerprint(text)});
const fixtures=[
 file("src/a.ts",'import {b} from "./b"; import("./late"); import x from "external"; export function same(){ let a=1; return a; } class First { same() {} } class Second { same() {} }'),
 file("src/late.ts","export const late=1;"),
 file("src/b.ts",'export {same} from "./a"; export const b=1;'),
 file("src/amb.ts",'import x from "./target";'),
 file("src/target.ts","export const x=1;"),
 file("src/target.js","export const x=2;"),
 file("android/A.kt",'package example\nimport example.B\n// class Fake\nclass A {\n fun same() {}\n}\nval raw = """\nclass NotReal\n"""'),
 file("android/B.kt","package example\nclass B"),
 file("notes.md","class NotParsed")
];
function fixture(files=fixtures){let revision=1,state="current",rows=files;const index={capture:()=>({scope,state,files:rows,revision:{workspaceId:scope.workspaceId,generation:revision,fingerprint:fingerprint(JSON.stringify(rows)),coverage:"complete"}})};return {index,set(next,nextState="current"){rows=next;state=nextState;revision++;},state(s){state=s;}};}
test("real TypeScript AST and Kotlin lexical candidates retain scopes and uncertainty",async()=>{const f=fixture(),g=createSymbolGraph({scope,fileIndex:f.index});const r=await g.refresh({principal:scope});assert.equal(r.published,true);const v=g.capture({principal:scope});assert.equal(v.coverage,"partial");const matches=g.lookup({principal:scope,query:"same"}).results;assert.equal(matches.length,4);assert.equal(new Set(matches.map(s=>s.id)).size,4);assert.equal(matches.filter(s=>s.confidence==="lexical").length,1);assert.equal(g.lookup({principal:scope,query:"Fake"}).results.length,0);assert.equal(g.lookup({principal:scope,query:"NotReal"}).results.length,0);assert.ok(v.edges.some(e=>e.from==="src/a.ts"&&e.to==="src/b.ts"&&e.resolution==="relative-path"));assert.ok(v.edges.some(e=>e.specifier==="external"&&e.resolution==="unresolved"));assert.ok(v.edges.some(e=>e.specifier==="./late"&&e.kind==="dynamic"&&e.to==="src/late.ts"));assert.ok(v.edges.some(e=>e.specifier==="./target"&&e.resolution==="ambiguous"));assert.ok(v.edges.some(e=>e.specifier==="example.B"&&e.resolution==="candidate"));assert.throws(()=>g.capture({principal:{...scope,workspaceId:"other"}}),/unauthorized/);});
test("symbol budget does not suppress imports in later files",async()=>{const f=fixture([file("a.ts","const a=1,b=2,c=3;"),file("b.ts",'import("./a");')]);const g=createSymbolGraph({scope,fileIndex:f.index,limits:{symbols:1,edges:4}});await g.refresh({principal:scope});const v=g.capture({principal:scope});assert.equal(v.symbols.length,1);assert.ok(v.edges.some(e=>e.from==="b.ts"&&e.to==="a.ts"));assert.equal(v.coverage,"partial");});
test("cycle-safe dependency and reverse traversal, explicit bounds",async()=>{const f=fixture(),g=createSymbolGraph({scope,fileIndex:f.index});await g.refresh({principal:scope});const v=g.traverse({principal:scope,files:["src/a.ts"],direction:"consumers",depth:6});assert.deepEqual(v.nodes.map(n=>n.file),["src/a.ts","src/b.ts"]);const b=g.traverse({principal:scope,files:["src/a.ts"],direction:"dependencies",maxNodes:1});assert.equal(b.truncated,true);assert.equal(b.coverage,"partial");});
test("unchanged parse cache reused; rename/delete stale spans not published",async()=>{const f=fixture(),g=createSymbolGraph({scope,fileIndex:f.index});await g.refresh({principal:scope});const first=g.capture({principal:scope});f.set(fixtures.filter(x=>x.path!=="src/b.ts").map(x=>x.path==="src/a.ts"?file("src/new.ts",x.text):x));assert.equal(g.capture({principal:scope}).state,"stale");const r=await g.refresh({principal:scope});assert.equal(r.published,true);assert.ok(r.stats.reused>0);assert.equal(g.lookup({principal:scope,query:"same"}).results.some(s=>s.source.path==="src/a.ts"),false);assert.ok(first.edges.some(e=>e.to==="src/b.ts"));assert.equal(g.capture({principal:scope}).edges.some(e=>e.to==="src/b.ts"),false);});
test("pressure and cancellation never replace previous generation",async()=>{const f=fixture();let pressure=false;const g=createSymbolGraph({scope,fileIndex:f.index,checkPressure:()=>pressure});await g.refresh({principal:scope});const revision=g.capture({principal:scope}).revision;f.set([file("next.ts","export const y=1")]);pressure=true;assert.equal((await g.refresh({principal:scope})).error,"full_graph_resource_pressure");assert.equal(g.capture({principal:scope}).revision,revision);pressure=false;const controller=new AbortController();controller.abort();assert.equal((await g.refresh({principal:scope,signal:controller.signal})).error,"full_graph_cancelled");});
test("parser failure and invalidation while parsing leave old graph stale",async()=>{const f=fixture([file("a.ts","let x=1")]);let fail=false,change=false;const g=createSymbolGraph({scope,fileIndex:f.index,parserFactory:()=>({parse:async rows=>{if(fail)throw Error("full_graph_parser_failed");if(change)f.state("stale");return rows.map(x=>({path:x.path,parsed:{symbols:[],imports:[],partial:true,limitations:[]}}));},close:async()=>{}})});assert.equal((await g.refresh({principal:scope})).published,true);const rev=g.capture({principal:scope}).revision;f.set([file("b.ts","let y=1")]);fail=true;assert.equal((await g.refresh({principal:scope})).error,"full_graph_parser_failed");fail=false;change=true;assert.equal((await g.refresh({principal:scope})).error,"full_graph_inputs_changed");assert.equal(g.capture({principal:scope}).revision,rev);});

test("budgeted incremental graph is identical to cold rebuild and reuses clipped prefixes",async()=>{
  const rows=[file("z.ts",'import "./a"; const z=1,w=2;'),file("a.ts","const a=1,b=2,c=3;"),file("k.kt","package example\nclass K"),file("user.kt","package other\nimport example.K\nclass User")];
  const f=fixture(rows),limits={symbols:2,edges:8,chunk:4},g=createSymbolGraph({scope,fileIndex:f.index,limits});
  await g.refresh({principal:scope});
  const forced=await g.refresh({principal:scope,force:true});
  assert.equal(forced.stats.parsed,0);assert.equal(forced.stats.reused,rows.length);
  assert.ok(g.capture({principal:scope}).edges.some(e=>e.specifier==="example.K"&&e.candidates.includes("k.kt")));
  const changed=rows.map(r=>r.path==="a.ts"?file("a.ts","// empty"):r);
  f.set(changed);
  const updated=await g.refresh({principal:scope});assert.equal(updated.published,true);
  const cold=fixture(changed),other=createSymbolGraph({scope,fileIndex:cold.index,limits});
  await other.refresh({principal:scope});
  assert.deepEqual(g.capture({principal:scope}).symbols,other.capture({principal:scope}).symbols);
  assert.deepEqual(g.capture({principal:scope}).edges,other.capture({principal:scope}).edges);
});
test("identical fingerprint rebinds durable graph generation without allocating nodes",async()=>{
  const f=fixture(),g=createSymbolGraph({scope,fileIndex:f.index});
  await g.refresh({principal:scope});
  const before=g.capture({principal:scope});f.set(fixtures);
  const r=await g.refresh({principal:scope}),after=g.capture({principal:scope});
  assert.equal(r.stats.unchanged,true);assert.equal(r.stats.parsed,0);
  assert.equal(after.revision.generation,2);assert.equal(after.symbols,before.symbols);assert.equal(after.edges,before.edges);
});
test("literal modules, TS substitutions, Kotlin extensions, wildcard and ambiguity stay advisory",async()=>{
  const rows=[
    file("a.ts",'export * from "./target.js"; require("./target"); import(`./target`); import(name); const targetOther=0; const target=1;'),
    file("target.ts","export const target=2;"),
    file("K.kt","package example\nclass K\nfun <T> List<T>.extension() = 1"),
    file("K2.kt","package example\nclass K"),
    file("User.kt","package other\nimport example.K as Alias\nimport example.*\nimport example.K.Inner\nimport example.extension\nclass User")
  ];
  const f=fixture(rows),g=createSymbolGraph({scope,fileIndex:f.index});
  await g.refresh({principal:scope});
  const v=g.capture({principal:scope});
  assert.equal(v.edges.filter(e=>e.from==="a.ts"&&e.to==="target.ts").length,3);
  assert.ok(v.edges.some(e=>e.from==="a.ts"&&e.specifier===null&&e.resolution==="unresolved"));
  assert.ok(v.edges.some(e=>e.specifier==="example.K"&&e.resolution==="ambiguous"&&e.candidates.length===2));
  assert.ok(v.edges.some(e=>e.specifier==="example.*"&&e.resolution==="candidate"&&e.candidates.length===2));
  assert.ok(v.edges.some(e=>e.specifier==="example.K.Inner"&&e.candidates.length===2));
  assert.ok(v.edges.some(e=>e.specifier==="example.extension"&&e.candidates.includes("K.kt")));
  assert.equal(g.lookup({principal:scope,query:"extension"}).results[0].name,"extension");
  assert.equal(g.lookup({principal:scope,query:"target"}).results[0].name,"target");
  assert.equal(v.coverage,"partial");assert.ok(v.stats.resolutionCounts.unresolved>=1);
});

test("lookup preserves rank, deterministic ties and pagination across repeated queries",async()=>{
  const names={
    "a.ts":["alpha","Alpha","ALPHA","alphaOne","AlphaOne","preAlpha","xalpha","ตรวจสอบAlpha","alpha"],
    "b.ts":["alpha","ALPHA","alphaTwo","prealpha","beta"]
  };
  const rows=Object.keys(names).map(key=>file(key,names[key].join("\n")));
  const f=fixture(rows);
  const g=createSymbolGraph({scope,fileIndex:f.index,parserFactory:()=>({
    parse:async files=>files.map(row=>({path:row.path,parsed:{
      symbols:names[row.path].map((name,offset)=>({name,offset,line:offset+1,column:1,end:offset+1,kind:"function",scope:[],confidence:"syntax"})),
      imports:[],qualified:[],limitations:[],partial:false
    }})),close:async()=>{}
  })});
  try{
    assert.equal((await g.refresh({principal:scope})).published,true);
    const original=g.capture({principal:scope}).symbols;
    const expected=["a.ts:0","a.ts:8","b.ts:0","a.ts:2","b.ts:1","a.ts:1","a.ts:4","a.ts:3","b.ts:2","a.ts:5","b.ts:3","a.ts:6","a.ts:7"];
    const collect=()=>{
      const found=[];let cursor;
      do{
        const page=g.lookup({principal:scope,query:"alpha",limit:4,cursor});
        found.push(...page.results);
        cursor=page.nextCursor;
      }while(cursor);
      assert.ok(found.every(symbol=>original.includes(symbol)));
      return found.map(symbol=>symbol.source.path+":"+symbol.source.offset);
    };
    assert.deepEqual(collect(),expected);
    assert.deepEqual(g.lookup({principal:scope,query:"ALPHA",limit:2}).results.map(s=>s.name),["ALPHA","ALPHA"]);
    assert.deepEqual(g.lookup({principal:scope,query:"ตรวจสอบ"}).results.map(s=>s.name),["ตรวจสอบAlpha"]);
    assert.deepEqual(g.lookup({principal:scope,query:"beta"}).results.map(s=>s.name),["beta"]);
    assert.equal(g.lookup({principal:scope,query:"absent"}).results.length,0);
    assert.deepEqual(collect(),expected);
    const cursor=g.lookup({principal:scope,query:"alpha",limit:4}).nextCursor;
    assert.throws(()=>g.lookup({principal:scope,query:"ALPHA",cursor}),/full_graph_cursor_stale/);
    f.set(rows);
    await g.refresh({principal:scope});
    assert.throws(()=>g.lookup({principal:scope,query:"alpha",cursor}),/full_graph_cursor_stale/);
  }finally{g.dispose({principal:scope});}
});
