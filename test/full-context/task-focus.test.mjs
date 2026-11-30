import test from "node:test";
import assert from "node:assert/strict";
import {taskFocus} from "../../packages/full-runtime/src/context/task-focus.mjs";
import {createHash} from "node:crypto";
const file=(path,text)=>({path,text,fingerprint:"sha256:"+createHash("sha256").update(text).digest("hex")});
const revision={workspaceId:"fixture",generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"};
const shared=file("noti/src/main/kotlin/example/TodoRouter.kt","package example\nclass TodoRouter { fun route() = Unit }\n");
const home=file("home/src/main/kotlin/home/HomeViewModel.kt","package home\nimport example.TodoRouter\nclass HomeViewModel { val todo = TodoRouter() }\n");
const testFile=file("noti/src/test/kotlin/example/TodoRouterTest.kt","package example\nclass TodoRouterTest\n");
const otherTest=file("other/src/test/kotlin/example/TodoRouterTest.kt","package example\nclass TodoRouterTest\n");
const account=file("account/src/main/kotlin/account/AccountViewModel.kt","package account\nclass AccountViewModel {\nfun deleteAccount() { repository.deleteAccount() }\n}\n");
const layout=file("account/src/main/res/values/strings.xml","<resources><string name=\"delete_account\">Delete account</string></resources>");
const unrelated=Array.from({length:40},(_,i)=>file("unrelated/src/main/kotlin/Noise"+i+".kt","package unrelated\nclass Noise"+i+"\n"));
const files={state:"current",revision,files:[...unrelated,otherTest,layout,home,account,testFile,shared]};
const sym=(f,name,kind="class")=>({name,kind,confidence:"lexical",source:{path:f.path,fingerprint:f.fingerprint,line:2,offset:f.text.indexOf(name)}});
const graph={state:"partial",coverage:"partial",revision,symbols:[sym(shared,"TodoRouter"),sym(home,"HomeViewModel"),sym(testFile,"TodoRouterTest"),sym(otherTest,"TodoRouterTest"),sym(account,"AccountViewModel"),sym(account,"deleteAccount","fun")],edges:[{from:home.path,to:null,candidates:[shared.path],resolution:"candidate",source:{fingerprint:home.fingerprint,line:2}}]};
test("mixed Thai Jira text ranks shared Android declarations and consumer/test candidates before unrelated files",()=>{
 const result=taskFocus({files,graph,query:"QCA-4321 ใช้ TodoRouter ของ Noti ร่วมกับ Home",requirements:["Reuse existing TodoRouter; preserve route behavior"],phase:"implement"});
 assert.equal(result.rows[0].content.path,shared.path);
 const row=result.rows[0];
 assert.equal(row.content.declaration.name,"TodoRouter");
 assert.match(row.content.excerpt.preview,/class TodoRouter/);
 assert.equal(row.source.fingerprint,shared.fingerprint);
 assert.ok(row.content.related.some(x=>x.path===home.path&&x.direction==="consumer"&&x.resolution==="candidate"&&x.sourcePath===home.path));
 assert.deepEqual(row.content.testCandidates.map(x=>x.path),[testFile.path]);
 assert.equal(result.meta.graphCoverage,"partial");
 assert.ok(result.rows.every(r=>!r.content.path.startsWith("unrelated/")));
 assert.equal(new Set(result.rows.map(r=>r.content.path)).size,result.rows.length);
});
test("bug task finds source body even without graph and resource path without claiming semantic precision",()=>{
 const result=taskFocus({files,graph:{...graph,revision:{...revision,generation:2}},query:"QCA-4470 แก้ deleteAccount API ไม่ถูกเรียก",requirements:["AccountViewModel invokes deleteAccount"],phase:"implement"});
 assert.equal(result.rows[0].content.path,account.path);
 assert.match(result.rows[0].content.excerpt.preview,/deleteAccount/);
 assert.equal(result.rows[0].content.declaration,undefined);
 assert.equal(result.rows[0].content.related,undefined);
 assert.equal(result.meta.graphCoverage,"unknown");
 const resource=taskFocus({files,graph,query:"delete_account",phase:"implement"});
 assert.ok(resource.rows.some(r=>r.content.path===layout.path));
});
test("review preserves changed paths, stale observations are suppressed and candidate limit is deterministic",()=>{
 const review=taskFocus({files,graph,query:"แก้บัค",changedFiles:[account.path],phase:"review"});
 assert.equal(review.rows[0].content.path,account.path);
 const stale=taskFocus({files:{...files,state:"stale"},graph,query:"TodoRouter",phase:"implement"});
 assert.deepEqual(stale.rows,[]);assert.equal(stale.meta.state,"stale");
 const candidates=Array.from({length:20},(_,i)=>file("a/Noise"+String(i).padStart(2,"0")+".kt","class Noise\n"));
 const one=taskFocus({files:{...files,files:candidates},graph,query:"Noise",phase:"implement"});
 const two=taskFocus({files:{...files,files:[...candidates].reverse()},graph,query:"Noise",phase:"implement"});
 assert.equal(one.rows.length,6);assert.equal(one.meta.omittedBySelection,14);
 assert.deepEqual(one.rows,two.rows);
});
test("identifier with regex punctuation is literal; no text match means no invented candidate",()=>{
 const dollar=file("src/handler.ts","const $route = 1;\n");
 const result=taskFocus({files:{...files,files:[dollar]},graph,query:"$route",phase:"implement"});
 assert.equal(result.rows.length,1);
 assert.match(result.rows[0].content.excerpt.preview,/\$route/);
 assert.deepEqual(taskFocus({files,graph,query:"QCA-4321 แก้บัค",phase:"implement"}).rows,[]);
});

test("held-out receipt duplicate: prefer exact live import candidate; preview and legacy stay advisory",()=>{
 const primary=file("payments/src/main/kotlin/pay/ReceiptMapper.kt","package pay\nclass ReceiptMapper");
 const old=file("legacy/src/main/kotlin/old/ReceiptMapper.kt","package old\nclass ReceiptMapper");
 const demo=file("preview/src/main/kotlin/sample/ReceiptMapperPreview.kt","package sample\nclass ReceiptMapperPreview");
 const caller=file("checkout/src/main/kotlin/shop/CheckoutViewModel.kt","package shop\nimport pay.ReceiptMapper\nclass CheckoutViewModel");
 const fixture=file("payments/src/test/kotlin/pay/ReceiptMapperTest.kt","package pay\nimport old.ReceiptMapper\nclass ReceiptMapperTest");
 const all=[primary,old,demo,caller,fixture];
 const edge=(from,to,specifier,resolution="candidate",extra={})=>({from:from.path,to:null,candidates:[to.path],specifier,resolution,source:{fingerprint:from.fingerprint,line:2},...extra});
 const edges=[edge(caller,primary,"pay.ReceiptMapper"),edge(caller,primary,"pay.ReceiptMapper"),edge(demo,old,"old.ReceiptMapper"),edge(fixture,old,"old.ReceiptMapper")];
 const view={...files,files:all},g={...graph,symbols:all.map(f=>sym(f,f.path.split("/").at(-1).replace(".kt",""))),edges};
 const result=taskFocus({files:view,graph:g,query:"ReceiptMapper CheckoutViewModel",requirements:["Preserve old mapping"],phase:"implement"});
 // Both named declarations are legitimate targets; the caller can rank
 // first for a consumer-specific defect. The duplicate must not displace
 // the uniquely imported mapper or be treated as an active implementation.
 const selected=result.rows.find(r=>r.content.path===primary.path);
 assert.ok(selected);
 assert.equal(selected.content.role,"imported-implementation-candidate");
 assert.equal(selected.content.observedImporters,1);
 assert.ok(selected.content.related.some(x=>x.path===caller.path&&x.observedImport));
 assert.ok(result.rows.some(r=>r.content.path===caller.path));
 assert.ok(!result.rows.some(r=>[old.path,demo.path,fixture.path].includes(r.content.path)));
 assert.ok(result.meta.deferredReferences.some(r=>r.path===old.path&&r.role==="comparison-reference"));
 assert.match(result.meta.guidance,/preserve constraints/);
 const reversed=taskFocus({files:{...view,files:[...all].reverse()},graph:{...g,edges:[...edges].reverse()},query:"ReceiptMapper CheckoutViewModel",requirements:["Preserve old mapping"],phase:"implement"});
 assert.deepEqual(result,reversed);
});
test("held-out named legacy source is retained when explicitly requested or uniquely imported",()=>{
 const main=file("payment/InvoiceService.ts","export class InvoiceService {}");
 const legacy=file("legacy/InvoiceService.ts","export class InvoiceService {}");
 const preview=file("preview/InvoiceServicePreview.ts","export class InvoiceServicePreview {}");
 const caller=file("app/Checkout.ts","import {InvoiceService} from '../legacy/InvoiceService';");
 const view={...files,files:[main,legacy,preview,caller]};
 const symbols=[sym(main,"InvoiceService"),sym(legacy,"InvoiceService"),sym(preview,"InvoiceServicePreview")];
 const edge={from:caller.path,to:legacy.path,candidates:[legacy.path],resolution:"relative-path",specifier:"../legacy/InvoiceService",source:{fingerprint:caller.fingerprint,line:1}};
 const live=taskFocus({files:view,graph:{...graph,symbols,edges:[edge]},query:"InvoiceService",phase:"implement"});
 assert.equal(live.rows[0].content.path,legacy.path);
 assert.equal(live.rows[0].content.role,"imported-implementation-candidate");
 assert.equal(live.rows[0].content.pathHint,"legacy");
 const named=taskFocus({files:view,graph:{...graph,symbols,edges:[]},query:"InvoiceServicePreview",phase:"implement"});
 assert.ok(named.rows.some(r=>r.content.path===preview.path&&r.content.role==="inspect-named-source"));
 const review=taskFocus({files:view,graph:{...graph,symbols,edges:[]},query:"InvoiceService",changedFiles:[legacy.path],phase:"review"});
 assert.ok(review.rows.some(r=>r.content.path===legacy.path));
});
test("stale, wildcard and ambiguous imports cannot elevate a comparison candidate",()=>{
 const main=file("billing/Bill.kt","class Bill");
 const legacy=file("legacy/Bill.kt","class Bill");
 const caller=file("billing/Entry.kt","import legacy.*\nclass Entry");
 const view={...files,files:[main,legacy,caller]};
 const base={from:caller.path,to:null,candidates:[legacy.path],resolution:"candidate",specifier:"legacy.*",source:{fingerprint:caller.fingerprint,line:1}};
 const symbols=[sym(main,"Bill"),sym(legacy,"Bill")];
 const edges=[base,{...base,specifier:"legacy.Bill",resolution:"ambiguous",candidates:[main.path,legacy.path]},{...base,specifier:"legacy.Bill",source:{fingerprint:"stale",line:1}}];
 const result=taskFocus({files:view,graph:{...graph,symbols,edges},query:"Bill",phase:"implement"});
 assert.ok(!result.rows.some(r=>r.content.path===legacy.path));
 assert.equal(result.rows.find(r=>r.content.path===main.path).content.observedImporters,undefined);
 assert.ok(result.meta.deferredReferences.some(r=>r.path===legacy.path));
 const noGraph=taskFocus({files:view,graph:{...graph,state:"stale",symbols,edges},query:"Bill",phase:"implement"});
 assert.ok(noGraph.rows.some(r=>r.content.path===legacy.path),"no current graph must not conceal comparison candidate");
 const only=taskFocus({files:{...view,files:[legacy]},graph:{...graph,symbols:[symbols[1]],edges:[]},query:"Bill",phase:"implement"});
 assert.equal(only.rows[0].content.path,legacy.path);
 assert.equal(only.rows[0].content.role,"comparison-reference");
});

test("criterion anchors retain additional declarations and observed control flow without asserting coverage",()=>{
 const f=file("account/AccountViewModel.kt","package account\nfun deleteAccount() {\n if (!confirmed) return\n if (position == null) return\n api.deleteAccount()\n}\nfun restoreAccount() {}\n");
 const syms=[{...sym(f,"deleteAccount","fun"),source:{...sym(f,"deleteAccount","fun").source,line:2}},{...sym(f,"restoreAccount","fun"),source:{...sym(f,"restoreAccount","fun").source,line:7}}];
 const requirements=["Fix deleteAccount","Cancellation never calls the API","Preserve restoreAccount","Fix deleteAccount"];
 const view={...files,files:[f]},g={...graph,symbols:syms,edges:[]};
 const result=taskFocus({files:view,graph:g,query:"deleteAccount restoreAccount",requirements,phase:"implement"});
 assert.deepEqual(result.meta.reviewCriteria.preserve,[2,3]);
 assert.equal(result.meta.reviewCriteria.count,3);
 assert.match(result.meta.reviewCriteria.meaning,/unverified/);
 const candidate=result.rows[0].content;
 const named=[candidate.declaration,...candidate.declarationAnchors];
 assert.deepEqual(named.find(s=>s.name==="deleteAccount").criteria,[1]);
 assert.deepEqual(named.find(s=>s.name==="restoreAccount").criteria,[3]);
 assert.equal(candidate.nearbyControlFlow[0].line,3);
 assert.match(candidate.nearbyControlFlow[0].preview,/!confirmed/);
 assert.equal(candidate.nearbyControlFlow.length,2);
 const stale=taskFocus({files:view,graph:{...g,revision:{...revision,generation:2}},query:"deleteAccount",requirements,phase:"implement"});
 assert.ok(!stale.rows[0].content.declarationAnchors);
 assert.ok(!stale.rows[0].content.declaration);
});
test("expanded retrieval is an opt-in superset of compact candidates including comparison sources",()=>{
 const main=file("active/Router.ts","export class Router {}");
 const old=file("legacy/Router.ts","export class Router {}");
 const extras=Array.from({length:15},(_,i)=>file("feature/Route"+i+".ts","export const Router = 1;"));
 const view={...files,files:[main,old,...extras]};
 const g={...graph,symbols:[sym(main,"Router"),sym(old,"Router")],edges:[]};
 const args={files:view,graph:g,query:"Router",requirements:["Preserve Router"],phase:"implement"};
 const compact=taskFocus(args),expanded=taskFocus({...args,detail:"expanded"});
 assert.equal(compact.rows.length,6);assert.equal(expanded.rows.length,12);
 assert.ok(compact.rows.every(c=>expanded.rows.some(e=>e.content.path===c.content.path)));
 assert.equal(expanded.meta.detail,"expanded");assert.equal(expanded.meta.omittedBySelection,5);
 const limited={...args,files:{...view,files:[main,old]}};
 assert.deepEqual(taskFocus(limited).rows.map(r=>r.content.path),[main.path]);
 assert.ok(taskFocus({...limited,detail:"expanded"}).rows.some(r=>r.content.path===old.path&&r.content.role==="comparison-reference"));
});

test("common programming literals cannot fill the task shortlist with unrelated source",()=>{
 const target=file("feature/Count.ts","export function loadCount(){return true;}"),noise=file("misc/Widget.ts","export const widget={ready:true,other:null};");
 const result=taskFocus({files:{...files,files:[target,noise]},graph:{...graph,symbols:[sym(target,"loadCount","function")],edges:[]},query:"loadCount",requirements:["loadCount returns true; preserve false/null behavior"],phase:"implement"});
 assert.deepEqual(result.rows.map(r=>r.content.path),[target.path]);
});
