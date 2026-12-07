// End-to-end retrieval fixtures through the real metadata index and Learning DO,
// followed by the same selective envelope used by learn_prepare. No live accounts.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";

async function loadEngine(ref) {
  const plugins = [{
    name: "cloudflare-stub",
    setup(b) {
      b.onResolve({filter: /^cloudflare:workers$/}, () => ({path:"stub",namespace:"stub"}));
      b.onLoad({filter: /.*/,namespace:"stub"}, () => ({
        contents:"export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env;}}",
      }));
    },
  }];
  if (ref) plugins.push({
    name: "baseline-source",
    setup(b) {
      b.onLoad({filter: /[/\\]src[/\\]learning(?:-relevance)?\.ts$/}, args => ({
        contents: execFileSync("git", ["show", ref + ":" + relative(process.cwd(), args.path).replaceAll("\\","/")], {encoding:"utf8"}),
        loader:"ts",
      }));
    },
  });
  const bundle = await build({
    stdin:{contents:'export {Learning} from "./src/learning"; export {buildLearnRelevanceContext,buildRelevantLearnEnvelope,selectRelevantLearnRecords,withRequiredLearnCoverage} from "./src/learning-relevance";',resolveDir:process.cwd()},
    bundle:true,write:false,format:"esm",platform:"neutral",plugins,
  });
  return import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].text).toString("base64"));
}

const projectKey="fixture-project";
const agentId="fixture-agent";
const scopes=[{scope:"global"},{scope:"project",scopeKey:projectKey},{scope:"agent",scopeKey:agentId}];
const date="2026-11-01T00:00:00Z";
async function account(engine) {
  const db=new DatabaseSync(":memory:");
  const sql={exec(query,...args){
    const stmt=db.prepare(query);
    const rows=stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);
    return {toArray:()=>rows};
  }};
  const learning=new engine.Learning({storage:{sql,transactionSync(fn){
    db.exec("BEGIN");try{const result=fn();db.exec("COMMIT");return result;}
    catch(err){db.exec("ROLLBACK");throw err;}
  }}},{});
  let serial=0;
  function insert(key,kind,content,opts={}) {
    const scope=opts.scope??"project";
    const scopeKey=scope==="global"?null:opts.scopeKey??(scope==="agent"?agentId:projectKey);
    const id="mem_"+String(++serial).padStart(64,"0");
    sql.exec("INSERT INTO learning_memory_v1(id,memory_key,kind,scope,scope_key,content,confidence,positive_feedback,negative_feedback,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      id,key,kind,scope,scopeKey,content,opts.confidence??100,opts.feedback??0,0,date,opts.updatedAt??date).toArray();
    return id;
  }
  async function call(path,body) {
    const res=await learning.fetch(new Request("https://learning.internal"+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}));
    assert.equal(res.status,200,path);
    return res.json();
  }
  // Production initializes its private schema lazily on the first request.
  await call("/profile", {limit:1});
  return {db,sql,insert,call};
}
function record(id,key,kind,content,opts={}) {
  return {id,key,kind,content,scope:"project",scopeKey:projectKey,confidence:100,
    positiveFeedback:0,negativeFeedback:0,createdAt:date,updatedAt:date,...opts};
}
async function prepare(engine,a,query,phase,loaded=[],limit=10,candidateLimit=64) {
  const started=performance.now();
  const c=await a.call("/candidates",{scopes,query,phase,candidateLimit,
    loadedMemoryIds:loaded,needsProjectRouting:false,needsAgentRouting:false});
  const ctx=engine.buildLearnRelevanceContext("learn_prepare",{phase},projectKey,agentId,query);
  const remaining=c.items.filter(r=>!loaded.includes(r.id));
  const envelope=engine.buildRelevantLearnEnvelope(remaining,scopes,ctx,limit,420,{
    selective:true,codingAlreadyLoaded:c.entries.some(e=>e.kind==="coding_style"&&e.validity_status!=="deprecated"&&loaded.includes(e.id)),
  });
  const result=engine.withRequiredLearnCoverage(envelope,c.entries,c.items,scopes,ctx,loaded);
  return {c,result,ms:performance.now()-started};
}
const safety="core-workspace-safety",coding="general-coding-standard",style="response-style";
const cases=[
  {query:"Implement calendar resume lifecycle refresh",phase:"implement",expected:[safety,coding,style,"calendar-lifecycle-resume","calendar-refresh-cache"]},
  {query:"Read Jira acceptance criteria",phase:"read",expected:[safety,style,"jira-acceptance-criteria"]},
  {query:"Publish npm release tag",phase:"general",expected:[safety,style,"npm-release-publish"]},
  {query:"รูปภาพไม่แสดงในแกลเลอรี",phase:"implement",expected:[safety,coding,style,"image-gallery"]},
  {query:"Explain an unfamiliar topic",phase:"general",expected:[safety,style]},
];
async function benchmark(engine,verify) {
  const a=await account(engine);
  try {
    a.insert(safety,"workflow","Verify workspace ownership before mutation.",{scope:"global",confidence:0});
    a.insert(coding,"coding_style","Trace state transitions and preserve existing contracts.",{scope:"global",confidence:5});
    a.insert(style,"response_style","Use clear concise explanations.",{scope:"global"});
    a.insert("calendar-lifecycle-resume","problem_solving","Calendar lifecycle resumes must retain the existing data.",{confidence:1});
    a.insert("calendar-refresh-cache","workflow","Only refresh calendar cache on explicit user request.",{confidence:1});
    a.insert("jira-acceptance-criteria","workflow","Read Jira acceptance criteria before changing behavior.",{confidence:1});
    a.insert("npm-release-publish","workflow","Publish npm release tag after authorization.",{confidence:1});
    a.insert("image-gallery","problem_solving","แก้ปัญหารูปภาพไม่แสดงในแกลเลอรีและซิงก์รูปภาพ",{confidence:1});
    a.insert("calendar-foreign-project","workflow","Calendar resume lifecycle refresh",{scopeKey:"foreign-project"});
    a.insert("calendar-foreign-agent","agent_context","Calendar resume lifecycle refresh",{scope:"agent",scopeKey:"other-agent"});
    for(let i=0;i<100;i++)a.insert("frontend-dashboard-"+i,"coding_style","Dashboard layout, CSS color and responsive navigation.",{feedback:20});
    for(let i=0;i<100;i++)a.insert("unrelated-workflow-"+i,"workflow","Git commit convention and terminal output formatting "+i,{feedback:20});
    // These high-score exact-topic records must remain discoverable for audit
    // without being hydrated or delivered.
    for(let i=0;i<16;i++){
      const id=a.insert("calendar-resume-retired-"+i,"workflow","Calendar resume lifecycle refresh.");
      await a.call("/lifecycle/status",{id,status:"deprecated",reason:"Retired fixture behavior replaced",evidenceRef:"test:retrieval-retired"});
    }
    let selected=0,hits=0,expectedTotal=0,criticalHits=0,chars=0,hydrated=0;
    const samples=[], details=[];
    for(const test of cases){
      let last;
      for(let trial=0;trial<12;trial++){
        last=await prepare(engine,a,test.query,test.phase);
        if(trial>=2)samples.push(last.ms);
      }
      const {c,result}=last;
      const keys=result.items.map(r=>r.key);
      const found=keys.filter(key=>test.expected.includes(key)).length;
      if(verify){
        assert.deepEqual(new Set(keys),new Set(test.expected),test.query+" returned "+keys.join(", "));
        assert.equal(result.coverage.status,"complete");
        assert.ok(c.items.every(r=>r.validity?.status!=="deprecated"));
        assert.ok(c.items.length<=64);
        assert.ok(c.entries.some(e=>e.validity_status==="deprecated"),"retired metadata remains discoverable");
        assert.ok(keys.length<10,"limit is a ceiling, not a quota");
      }
      selected+=keys.length;hits+=found;expectedTotal+=test.expected.length;
      criticalHits+=Number(keys.includes(safety));
      chars+=result.items.reduce((sum,r)=>sum+r.content.length,0);
      hydrated+=c.items.length;
      details.push({query:test.query,selected:keys.length,relevant:found,expected:test.expected.length});
    }
    samples.sort((a,b)=>a-b);
    return {precision: +(hits/Math.max(1,selected)).toFixed(3),recall:+(hits/expectedTotal).toFixed(3),
      criticalRecall:criticalHits+"/"+cases.length,selected,relevant:hits,expected:expectedTotal,
      contextChars:chars,meanHydrated:hydrated/cases.length,
      p50Ms:+samples[Math.floor(samples.length*.5)].toFixed(3),
      p95Ms:+samples[Math.ceil(samples.length*.95)-1].toFixed(3),details};
  }finally{a.db.close();}
}
const engine=await loadEngine();
const current=await benchmark(engine,true);

{
  const a=await account(engine);
  try{
    const loaded=[];
    loaded.push(a.insert(safety,"workflow","Verify workspace ownership.",{scope:"global"}));
    loaded.push(a.insert(coding,"coding_style","General coding standard.",{scope:"global"}));
    for(let i=0;i<60;i++)loaded.push(a.insert("calendar-old-loaded-"+i,"workflow","Calendar lifecycle refresh resume."));
    const fresh=a.insert("calendar-new-edge","problem_solving","Calendar lifecycle refresh resume new edge case.",{confidence:0});
    a.insert("unrelated-css","coding_style","CSS colors and styles.");
    const retired=a.insert("required-retired-calendar","workflow","Retired calendar requirement.");
    await a.call("/lifecycle/status",{id:retired,status:"deprecated",reason:"Retired fixture required rule",evidenceRef:"test:retired-required"});
    const {c,result}=await prepare(engine,a,"Calendar lifecycle refresh resume","implement",loaded,10,8);
    assert.ok(c.items.some(r=>r.id===fresh),"loaded memories must not consume the hydration cap");
    assert.ok(c.items.every(r=>!loaded.includes(r.id)&&r.id!==retired));
    assert.deepEqual(result.items.map(r=>r.id),[fresh],"do not preload a second unrelated coding standard");
    assert.ok(result.coverage.previouslyLoadedIds.includes(loaded[0]));
    assert.ok(result.coverage.missingKeys.includes("required-retired-calendar"),"deprecated required rule remains visible in coverage");
    assert.equal(result.coverage.status,"incomplete");
  }finally{a.db.close();}
}

{
  const ctx=engine.buildLearnRelevanceContext("learn_prepare",{phase:"implement"},projectKey,agentId,"cache replacement");
  const phrase="During cache replacement preserve the original directory hierarchy, verify downloaded bytes, validate the expected hash, and ";
  const yes=record("yes","cache-replacement-allow","workflow",phrase+"allow replacing the destination file.");
  const no=record("no","cache-replacement-deny","workflow",phrase+"never allow replacing the destination file.");
  const duplicate=record("duplicate","cache-replacement-copy","workflow",yes.content,{confidence:0});
  const shared=record("shared","cache-replacement-policy","workflow","Approved replacement policy.",{origin:"shared",groupId:"team",approvedBy:"reviewer"});
  const personal=record("personal","cache-replacement-policy","workflow","Cache replacement policy has a different private value.");
  const foreign=record("foreign","cache-replacement-foreign","workflow",phrase,{scopeKey:"foreign"});
  const result=engine.buildRelevantLearnEnvelope([yes,no,duplicate,shared,personal,foreign],scopes,ctx,10,420,{selective:true});
  assert.deepEqual(new Set(result.items.map(r=>r.id)),new Set(["yes","no","shared"]),"only exact duplicate is removed, approved team rule wins, foreign scope is excluded");
  assert.equal(result.conflicts[0].personalId,"personal");
  assert.deepEqual(engine.selectRelevantLearnRecords([no,yes,duplicate],ctx,10,{selective:true}).map(r=>r.id),
    engine.selectRelevantLearnRecords([duplicate,yes,no],ctx,10,{selective:true}).map(r=>r.id),"ranking is stable across input order");
}

const baselineRef=process.argv.find(arg=>arg.startsWith("--baseline="))?.slice("--baseline=".length);
const baseline=baselineRef?await benchmark(await loadEngine(baselineRef),false):undefined;
console.log(JSON.stringify({kind:"labeled-retrieval-relevance-fixture",environment:"Local Node + SQLite; no Cloudflare network or production account",cases:cases.length,
  ...(baseline?{baselineRef,baseline}:{}),current},null,2));
console.log("PASS relevance, required recall, scope, lifecycle, incremental hydration, exact deduplication and approved shared precedence");
