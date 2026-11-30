import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {activityRows,filterActivityRows} from "../../apps/full-desktop/src/format.mjs";
import {createViewStateStore} from "../../apps/full-desktop/src/view-state.mjs";

test("cached time labels preserve locale, midnight and live timezone changes in an isolated process",()=>{
  const moduleUrl=new URL("../../apps/full-desktop/src/format.mjs",import.meta.url).href;
  const source=`
    import assert from "node:assert/strict";
    import {timeLabel,resetTimeFormatter} from ${JSON.stringify(moduleUrl)};
    const NativeDateTimeFormat=Intl.DateTimeFormat;
    let locale="en-US",created=0;
    Intl.DateTimeFormat=function(_locales,options){created++;return new NativeDateTimeFormat([locale],options);};
    const options={hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false};
    const values=["2026-01-01T00:00:00Z","2026-07-01T00:00:00Z",
      "2026-03-08T06:59:59Z","2026-03-08T07:00:00Z",
      "2026-11-01T05:30:00Z","2026-11-01T06:30:00Z","1890-01-01T00:00:00Z"];
    resetTimeFormatter();
    for(const value of [null,undefined,"",0,false])assert.equal(timeLabel(value),"");
    assert.equal(timeLabel("not-a-date-too-long"),"not-a-date-too-l");
    assert.equal(created,0,"invalid or missing values allocate no formatter");
    let checked=0;
    for(locale of ["en-US","en-GB","th-TH","ar-EG"]){
      resetTimeFormatter();
      for(const zone of ["UTC","Asia/Bangkok","America/New_York","Europe/Paris","Pacific/Chatham"]){
        process.env.TZ=zone;
        for(const value of values){
          assert.equal(timeLabel(value),new Date(value).toLocaleTimeString([locale],options),locale+" "+zone+" "+value);
          checked++;
        }
        const midnight=new Date(2026,0,1,0,0,0);
        assert.equal(timeLabel(midnight),midnight.toLocaleTimeString([locale],options));
        checked++;
      }
    }
    assert.equal(created,4,"one formatter per locale lifetime, independent of timezone changes");
    console.log(JSON.stringify({checked,created}));
  `;
  const result=spawnSync(process.execPath,["--input-type=module"],{input:source,encoding:"utf8",timeout:15000,windowsHide:true});
  assert.equal(result.status,0,result.stderr||result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout),{checked:160,created:4});
});

test("activity rows share deterministic presentation while preserving filters and event identity",()=>{
  const events=Object.freeze([
    Object.freeze({requestId:"git",action:"terminal.exec",operation:"Review Git status",project:"chat-relay",ok:true}),
    Object.freeze({requestId:"failed-search",action:"fs.search",path:"test/ภาษาไทย.ts",project:"buddy-android",ok:false}),
    Object.freeze({requestId:"command",action:"terminal.exec",operation:"Run tests",project:"chat-relay",ok:true}),
    Object.freeze({requestId:"reads",action:"fs.readMany",operation:"Read 4 files · 1KB",ok:true})
  ]);
  const rows=activityRows(events),ids=values=>values.map(row=>row.event.requestId);
  assert.deepEqual(rows.map(row=>row.formatted.title),["Check Git status","Search failed","Run command","Read 4 files"]);
  assert.equal(rows[0].event,events[0]);
  assert.equal(filterActivityRows(rows),rows);
  assert.equal(filterActivityRows(rows,"  "),rows);
  assert.deepEqual(ids(filterActivityRows(rows," SEARCH FAILED ")),["failed-search"]);
  assert.deepEqual(ids(filterActivityRows(rows,"ภาษาไทย")),["failed-search"]);
  assert.deepEqual(ids(filterActivityRows(rows,"CHAT-RELAY")),["git","command"]);
  assert.deepEqual(ids(filterActivityRows(rows,"",true)),["failed-search"]);
  assert.deepEqual(ids(filterActivityRows(rows,"command",true)),[]);
  assert.deepEqual(ids(filterActivityRows(rows,"missing")),[]);
  assert.equal(rows[1].formatted,filterActivityRows(rows,"failed")[0].formatted);
});

function storageFixture(){
  const data=new Map();let writes=0,attempts=0,fail=false;
  const storage={getItem:key=>data.get(key)??null,removeItem:key=>data.delete(key),
    setItem(key,value){attempts++;if(fail)throw Error("storage unavailable");writes++;data.set(key,value);}};
  return {storage,data,get writes(){return writes;},get attempts(){return attempts;},set fail(value){fail=value;}};
}
test("view metadata skips duplicate writes but persists every changed scroll synchronously",()=>{
  const fixture=storageFixture(),store=createViewStateStore(fixture.storage);
  for(let i=0;i<100;i++)store.write("scope-a","session-a","Activity",{Activity:42,Output:Infinity,body:"excluded"});
  assert.equal(fixture.writes,1);
  store.write("scope-a","session-a","Activity",{Activity:43});
  assert.equal(fixture.writes,2);
  const latest=JSON.parse([...fixture.data.values()][0]);
  assert.equal(latest.scroll.Activity,43,"changed value is durable without timers or pagehide");
  assert.deepEqual(Object.keys(latest.scroll),["Activity","Changes","Output","Evidence"]);
  store.write("scope-a","session-a","Output",{Activity:43});
  assert.equal(fixture.writes,3);
  store.write("scope-a","session-b","Output",{Activity:43});
  assert.equal(fixture.writes,4);
  store.write("scope-b","session-b","Output",{Activity:43});
  assert.equal(fixture.writes,5);
  assert.ok([...fixture.data.values()][0].length<2048);
  assert.equal(JSON.parse([...fixture.data.values()][0]).scopeId,"scope-b");
});
test("view write deduplication never skips a failed write or survives an authority clear",()=>{
  const fixture=storageFixture(),store=createViewStateStore(fixture.storage);
  fixture.fail=true;store.write("scope-a","session-a","Activity",{Activity:7});
  fixture.fail=false;store.write("scope-a","session-a","Activity",{Activity:7});
  assert.equal(fixture.attempts,2);assert.equal(fixture.writes,1);
  store.write("scope-a","session-a","Activity",{Activity:7});assert.equal(fixture.attempts,2);
  store.clear();assert.equal(fixture.data.size,0);
  store.write("scope-a","session-a","Activity",{Activity:7});assert.equal(fixture.writes,2);
  assert.equal(store.read("scope-b"),null);assert.equal(fixture.data.size,0);
  store.write("scope-b","session-a","Activity",{Activity:7});assert.equal(fixture.writes,3);
  store.write("scope-b",null,"Activity");assert.equal(fixture.data.size,0);
  store.write("scope-b","session-a","Activity",{Activity:7});assert.equal(fixture.writes,4);
  fixture.storage.setItem("relay-full-view:v1","bad json");
  assert.equal(store.read("scope-b"),null);assert.equal(fixture.data.size,0);
  store.write("scope-b","session-a","Activity",{Activity:7});assert.equal(fixture.writes,6);
});
