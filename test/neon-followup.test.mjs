import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { FileManager } from "../agent/file-manager.mjs";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-neon-"));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  return {dir, files:new FileManager(dir)};
}

test("explicit file search matches name, content and preview without scanning its siblings", async t => {
  const {dir,files} = await fixture(t);
  const target=path.join(dir,"needle.ts");
  await fs.writeFile(target,"first\nneedle here\nlast\n");
  await fs.writeFile(path.join(dir,"sibling.ts"),"needle");
  const result=await files.startSearch(target,"needle","content",10,3);
  assert.equal(result.status,"COMPLETED");
  assert.equal(result.scanned,1);
  assert.equal(result.totalResults,1);
  assert.equal(result.results[0].line,2);
  assert.match(result.results[0].preview.content,/needle here/);
  assert.equal((await files.startSearch(target,"needle","files")).totalResults,1);
  assert.equal((await files.startSearch(target,"missing","content")).totalResults,0);
  const batch=await files.batch([{op:"search",path:"needle.ts",pattern:"needle",searchType:"content"}],undefined,{basePath:dir});
  assert.equal(batch.results[0].ok,true);
  assert.equal(batch.results[0].result.totalResults,1);
});

test("single edit, batch edit and write share atomic queued mutations and preserve CRLF",async t=>{
  const {dir,files}=await fixture(t);
  const target=path.join(dir,"code.txt");
  await files.write(target,"A\r\nB\r\n");
  const [a,b,c]=await Promise.all([
    files.edit(target,"A\nB","C\nD"),
    files.editMany([{op:"edit",path:"code.txt",edits:[{oldText:"C\nD",newText:"E\nF"}]}],dir),
    files.write(target,"G\r\n","append"),
  ]);
  assert.equal(a.replacements,1);
  assert.equal(b.succeeded,1);
  assert.equal(c.type,"file");
  assert.equal(await fs.readFile(target,"utf8"),"E\r\nF\r\nG\r\n");
  await assert.rejects(files.edit(target,"stale","wrong"),/replacement_count_mismatch/);
  assert.equal(await fs.readFile(target,"utf8"),"E\r\nF\r\nG\r\n");
  await fs.writeFile(target,Buffer.from([0xff]));
  await assert.rejects(files.edit(target,"x","y"),/invalid_utf8/);
  assert.deepEqual(await fs.readFile(target),Buffer.from([0xff]));
  assert.deepEqual(await fs.readdir(dir),["code.txt"]);
});

test("missingOk is opt-in, handles absent descendants and preserves root boundaries",async t=>{
  const {dir,files}=await fixture(t);
  const missing=path.join(dir,"new","file.txt");
  assert.equal((await files.stat(missing,true)).exists,false);
  await assert.rejects(files.stat(missing),{code:"ENOENT"});
  await assert.rejects(files.stat(path.join(path.dirname(dir),"outside-relay-test","file.txt"),true),/path_not_allowed/);
  await fs.writeFile(path.join(dir,"yes.txt"),"yes");
  assert.equal((await files.stat(path.join(dir,"yes.txt"),true)).exists,true);
  const batch=await files.batch([{op:"stat",path:"new/file.txt",missingOk:true},{op:"stat",path:"yes.txt",missingOk:true}],undefined,{basePath:dir});
  assert.equal(batch.results[0].ok,true);
  assert.equal(batch.results[0].result.exists,false);
  assert.equal(batch.results[1].result.exists,true);
});
