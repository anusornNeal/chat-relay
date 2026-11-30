import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {captureWindowsFixtureTree,stopWindowsFixtureTree} from "../../scripts/full-packaging/performance-teardown.mjs";
import {remainingProcessIdentities} from "../../scripts/full-packaging/performance-processes.mjs";

const alive=child=>child.exitCode===null&&child.signalCode===null;
function message(child,kind,ms=8000){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.off("message",onMessage);reject(Error("owned_fixture_message_timeout_"+kind));},ms);
    function onMessage(value){if(value?.kind!==kind)return;clearTimeout(timer);child.off("message",onMessage);resolve(value);}
    child.on("message",onMessage);
  });
}
const bounded=(promise,ms=8000)=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error("owned_fixture_close_timeout")),ms);
  promise.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
});

test("fixture teardown rejects malformed, cyclic and over-limit ownership before OS effects",async()=>{
  const birth="2026-01-01T00:00:00.0000000Z";
  const root={pid:1,birth},row={pid:1,parentPid:0,creationDate:birth};
  for(const snapshot of [
    {root:{pid:0,birth},records:[row]},
    {root,records:[row,{...row}]},
    {root,records:[row,{pid:2,parentPid:3,creationDate:birth},{pid:3,parentPid:2,creationDate:birth}]},
    {root,records:Array.from({length:129},(_,index)=>({pid:index+1,parentPid:index,creationDate:birth}))},
    {root,records:[{...row,creationDate:null}]}
  ])await assert.rejects(stopWindowsFixtureTree(snapshot),/invalid_fixture_ownership/);
  await assert.rejects(stopWindowsFixtureTree({root,records:[row]},{waitMs:10001}),/invalid_fixture_stop_deadline/);
});

test("held-handle cleanup protects wrong-birth targets then stops an actual owned parent and child",{
  skip:process.platform!=="win32",timeout:60000
},async t=>{
  const leaf='process.on("message",value=>{if(value==="ping")process.send({kind:"leaf-pong",pid:process.pid});});process.once("disconnect",()=>process.exit(0));setInterval(()=>{},1000);';
  const parentScript='const {spawn}=require("node:child_process");const child=spawn(process.execPath,["-e",'+JSON.stringify(leaf)+'],{stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});'+
    'child.on("message",value=>{if(process.connected)process.send(value);});child.once("spawn",()=>process.send({kind:"ready",childPid:child.pid}));'+
    'function cleanup(){if(child.connected)child.disconnect();else if(child.exitCode===null)child.kill();}'+
    'process.on("message",value=>{if(value==="ping")child.send("ping");else if(value==="cleanup")cleanup();});process.once("disconnect",cleanup);child.once("close",()=>process.exit(0));';
  const parent=spawn(process.execPath,["-e",parentScript],{stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});
  const closed=new Promise((resolve,reject)=>{parent.once("error",reject);parent.once("close",(code,signal)=>resolve({code,signal}));});
  let snapshot;
  t.after(async()=>{
    if(alive(parent)&&parent.connected)parent.send("cleanup",()=>{});
    try{await bounded(closed);}
    finally{if(alive(parent)){parent.kill();await bounded(closed);}}
    if(snapshot){
      const residual=await remainingProcessIdentities(snapshot.records.map(row=>({pid:row.pid,birth:row.pid===snapshot.root.pid?snapshot.root.birth:snapshot.fullBirths?.[row.pid]??null})));
      assert.deepEqual(residual.remaining,[]);assert.deepEqual(residual.unknown,[]);
    }
    t.diagnostic(JSON.stringify({ownedParentClosed:true,ownedObservedChildrenClosed:snapshot?true:null}));
  });
  const ready=await message(parent,"ready");
  snapshot=await captureWindowsFixtureTree(parent);
  assert.equal(snapshot.root.pid,parent.pid);
  assert.ok(snapshot.records.some(row=>row.pid===ready.childPid&&row.parentPid===parent.pid),"actual child ancestry must be captured");
  const wrong={...snapshot,root:{...snapshot.root,birth:"2000"+snapshot.root.birth.slice(4)}};
  const denied=await stopWindowsFixtureTree(wrong);
  assert.equal(denied.ok,false);
  assert.ok(denied.processes.some(row=>row.pid===parent.pid&&row.status==="unknown-root-identity"));
  assert.equal(denied.processes.some(row=>row.status==="terminated"),false);
  assert.ok(denied.processes.every(row=>row.handleClosed===true),"all acquired wrong-identity handles must close");
  assert.equal(alive(parent),true);
  const pong=message(parent,"leaf-pong");parent.send("ping");assert.equal((await pong).pid,ready.childPid);
  const stopped=await stopWindowsFixtureTree(snapshot);
  snapshot.fullBirths=Object.fromEntries(stopped.processes.map(row=>[row.pid,row.birth]));
  assert.equal(stopped.ok,true,JSON.stringify(stopped));
  assert.equal(stopped.unknownCount,0);assert.deepEqual(stopped.lateUnknown,[]);
  for(const pid of [parent.pid,ready.childPid]){
    const row=stopped.processes.find(item=>item.pid===pid);assert.ok(row);
    assert.equal(row.exitObserved,true);assert.equal(row.handleClosed,true);
    assert.ok(["terminated","already-exited"].includes(row.status));
  }
  await bounded(closed);
  const residual=await remainingProcessIdentities(stopped.processes.map(({pid,birth})=>({pid,birth})));
  assert.deepEqual(residual.remaining,[]);assert.deepEqual(residual.unknown,[]);
});
