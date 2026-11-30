import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {createGitFileSource,eligiblePath} from "../../packages/full-runtime/src/intelligence/files/git-source.mjs";
import {createFileIndex} from "../../packages/full-runtime/src/intelligence/files/index.mjs";

const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
const scope={accountId:"account",agentId:"agent",projectId:"project",workspaceId:"workspace-a"};
const inside=(root,target)=>{const r=path.relative(root,target);return r===""||(!r.startsWith(".."+path.sep)&&r!==".."&&!path.isAbsolute(r));};
function authority(){
  let current=null,fail=false;
  return {readRevision:async()=>current,publishRevision:async({expectedGeneration,revision})=>{
    if(fail||expectedGeneration!==(current?.generation??0))return {acknowledged:false};
    current=revision;return {acknowledged:true,revision};
  },fail(){fail=true;},get current(){return current;}};
}
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-file-index-")),repo=path.join(dir,"repo");
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(repo);
  git(repo,"init","-b","main");git(repo,"config","user.email","test@example.test");git(repo,"config","user.name","Relay test");
  await fs.mkdir(path.join(repo,"src"));await fs.mkdir(path.join(repo,"build"));
  await fs.writeFile(path.join(repo,".gitignore"),".workspace/\nignored.txt\n");
  await fs.writeFile(path.join(repo,"src","one.js"),"export function alpha() { return 'common baseline'; }\n");
  await fs.writeFile(path.join(repo,"src","two.kt"),"class Alpha { fun greet() = \"common baseline\" }\n");
  await fs.writeFile(path.join(repo,"build","generated.js"),"excludedword");
  await fs.writeFile(path.join(repo,".env"),"excludedword");
  await fs.writeFile(path.join(repo,"ignored.txt"),"excludedword");
  await fs.writeFile(path.join(repo,"binary.bin"),Buffer.from([0,2,3,4]));
  git(repo,"add",".");git(repo,"commit","-m","baseline");
  const root=await fs.realpath(repo);
  const source=await createGitFileSource({root,checkTarget:async p=>inside(root,p)});
  const auth=authority();
  const index=createFileIndex({scope,source,readRevision:auth.readRevision,publishRevision:auth.publishRevision});
  return {dir,repo,source,index,auth};
}
const refresh=(f,extra={})=>f.index.refresh({principal:scope,...extra});
const query=(f,q,extra={})=>f.index.query({principal:scope,query:q,...extra});
test("lexical results have source revision, deterministic order and independent secret/generated/ignore policy",async t=>{
  const f=await fixture(t);
  assert.equal(query(f,"common").state,"missing");
  const built=await refresh(f);
  assert.equal(built.published,true);assert.equal(built.state,"current");
  const result=query(f,"common",{limit:1});
  assert.equal(result.results.length,1);assert.equal(result.algorithm,"deterministic-lexical-substring");
  assert.equal(result.revision,f.auth.current);assert.match(result.results[0].fingerprint,/^sha256:/);
  const next=query(f,"common",{limit:1,cursor:result.nextCursor});
  assert.notEqual(next.results[0].path,result.results[0].path);
  assert.equal(query(f,"excludedword").results.length,0);
  assert.ok(!f.index.capture({principal:scope}).files.some(x=>x.path==="binary.bin"));
  assert.equal(eligiblePath("../escape"),false);assert.equal(eligiblePath("src/.npmrc"),false);
  assert.throws(()=>query(f,"common",{principal:{...scope,workspaceId:"foreign"}}),/unauthorized/);
});
test("dirty and untracked worktree content remains isolated; hint refresh reuses unchanged entries",async t=>{
  const f=await fixture(t),other=path.join(f.dir,"other");
  git(f.repo,"worktree","add","-b","other",other);
  await fs.writeFile(path.join(f.repo,"src","one.js"),"export const mainOnly = 1;");
  await fs.writeFile(path.join(other,"src","one.js"),"export const otherOnly = 2;");
  await fs.writeFile(path.join(other,"new.js"),"export const untracked = 3;");
  const otherRoot=await fs.realpath(other),otherScope={...scope,workspaceId:"workspace-b"},auth=authority();
  const otherSource=await createGitFileSource({root:otherRoot,checkTarget:async p=>inside(otherRoot,p)});
  const otherIndex=createFileIndex({scope:otherScope,source:otherSource,readRevision:auth.readRevision,publishRevision:auth.publishRevision});
  await refresh(f);await otherIndex.refresh({principal:otherScope});
  assert.equal(query(f,"mainOnly").results.length,1);assert.equal(query(f,"otherOnly").results.length,0);
  assert.equal(otherIndex.query({principal:otherScope,query:"otherOnly"}).results.length,1);
  assert.equal(otherIndex.query({principal:otherScope,query:"untracked"}).results.length,1);
  assert.notEqual(f.auth.current.fingerprint,auth.current.fingerprint);
  const old=query(f,"mainOnly").revision;
  await fs.writeFile(path.join(f.repo,"src","one.js"),"export const updatedMainOnly = 42;");
  f.index.markDirty({principal:scope,paths:["src/one.js"]});
  assert.equal(query(f,"mainOnly").state,"stale");
  const fresh=await refresh(f);
  assert.equal(fresh.stats.whole,false);assert.equal(fresh.stats.read,1);
  assert.notEqual(fresh.revision.fingerprint,old.fingerprint);
  assert.equal(query(f,"updatedMainOnly").results.length,1);
  assert.equal(otherIndex.query({principal:otherScope,query:"updatedMainOnly"}).results.length,0);
});
test("rename/delete/overflow and HEAD change reconcile generation, with stale cursors rejected",async t=>{
  const f=await fixture(t);await refresh(f);
  const cursor=query(f,"common",{limit:1}).nextCursor;
  await fs.rename(path.join(f.repo,"src","one.js"),path.join(f.repo,"src","renamed.js"));
  await fs.unlink(path.join(f.repo,"src","two.kt"));
  f.index.markDirty({principal:scope,overflow:true});
  assert.equal(query(f,"common").state,"stale");
  const fresh=await refresh(f);
  assert.equal(fresh.state,"current");assert.equal(fresh.stats.whole,true);
  assert.deepEqual(query(f,"common").results.map(x=>x.path),["src/renamed.js"]);
  assert.throws(()=>query(f,"common",{cursor}),/cursor_stale/);
  git(f.repo,"add","-A");git(f.repo,"commit","-m","rename");
  f.index.markDirty({principal:scope,paths:["src/renamed.js"]});
  const head=await refresh(f);
  assert.equal(head.stats.whole,true);assert.ok(head.stats.reused>=1);
  assert.equal(f.index.capture({principal:scope}).head,git(f.repo,"rev-parse","HEAD"));
});
test("pressure, cancellation, revision ACK failure and invalidation during refresh preserve prior consistent generation",async t=>{
  const f=await fixture(t),auth=authority();let pressure=false,trigger=false,index;
  const source={...f.source,read:async(...args)=>{
    const result=await f.source.read(...args);
    if(trigger){trigger=false;index.markDirty({principal:scope,paths:["src/two.kt"]});}
    return result;
  }};
  index=createFileIndex({scope,source,readRevision:auth.readRevision,publishRevision:auth.publishRevision,checkPressure:()=>pressure,limits:{chunk:1}});
  const old=(await index.refresh({principal:scope})).revision;
  await fs.writeFile(path.join(f.repo,"src","one.js"),"newvalue");
  index.markDirty({principal:scope,paths:["src/one.js"]});
  pressure=true;
  assert.equal((await index.refresh({principal:scope})).error,"full_index_resource_pressure");
  assert.equal(index.capture({principal:scope}).revision,old);
  pressure=false;const abort=new AbortController();abort.abort();
  assert.equal((await index.refresh({principal:scope,signal:abort.signal})).error,"full_index_cancelled");
  trigger=true;
  assert.equal((await index.refresh({principal:scope})).error,"full_index_inputs_changed");
  assert.equal(index.query({principal:scope,query:"newvalue"}).state,"stale");
  auth.fail();
  assert.equal((await index.refresh({principal:scope})).error,"full_revision_publish_failed");
  assert.equal(index.capture({principal:scope}).revision,old);
});
test("bounded fallback observes current files, partial cache is explicit, and ordinary queries do not rescan",async t=>{
  const f=await fixture(t),auth=authority();let lists=0,reads=0;
  const source={...f.source,list:async(...args)=>{lists++;return f.source.list(...args);},read:async(...args)=>{reads++;return f.source.read(...args);}};
  const index=createFileIndex({scope,source,readRevision:auth.readRevision,publishRevision:auth.publishRevision,limits:{maxFiles:1,maxFallbackFiles:2}});
  const noIndex=await index.fallback({principal:scope,query:"common",paths:["src/one.js"]});
  assert.equal(noIndex.state,"current-source-fallback");assert.equal(noIndex.revision,null);assert.equal(noIndex.results.length,1);
  const partial=await index.refresh({principal:scope});
  assert.equal(partial.state,"partial");assert.equal(partial.revision.coverage,"partial");
  const previous=[lists,reads];
  index.query({principal:scope,query:"common"});index.query({principal:scope,query:"alpha"});
  assert.deepEqual([lists,reads],previous);
  index.dispose({principal:scope});
  assert.throws(()=>index.capture({principal:scope}),/disposed/);
});

test("parallel observations are bounded, ordered and settled before refresh failure",async()=>{
  const paths=Array.from({length:24},(_,i)=>"f"+String(i).padStart(2,"0")+".ts");
  let active=0,peak=0,fail=false;
  const wait=async(work)=>{active++;peak=Math.max(peak,active);try{await new Promise(r=>setImmediate(r));return work();}finally{active--;}};
  const source={list:async()=>({paths,head:"head",complete:true}),head:async()=>"head",
    read:p=>wait(()=>{if(fail&&p===paths[0])throw Error("full_unauthorized");return {state:"ready",stamp:p,entry:Object.freeze({path:p,stamp:p,bytes:1,text:"x",fingerprint:"sha256:"+"a".repeat(64)})};}),
    stamp:p=>wait(()=>p)};
  const auth=authority(),index=createFileIndex({scope,source,readRevision:auth.readRevision,publishRevision:auth.publishRevision,limits:{chunk:32}});
  const initial=await index.refresh({principal:scope});assert.equal(initial.published,true);assert.ok(peak>1&&peak<=8);
  assert.deepEqual(index.capture({principal:scope}).files.map(f=>f.path),paths);
  fail=true;const result=await index.refresh({principal:scope,force:true});
  assert.equal(result.error,"full_unauthorized");assert.equal(active,0);assert.equal(index.capture({principal:scope}).revision,initial.revision);
});
