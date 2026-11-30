// Controlled local-model task-completion proxy. No model-generated code or commands
// are executed. Each response selects bounded, pre-authored patch alternatives;
// actual hidden checks run against isolated synthetic source after applying them.
// Not a ChatGPT Instant benchmark or a full autonomous coding-agent comparison.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {performance} from "node:perf_hooks";
import {createHash} from "node:crypto";
import {tasks as originalTasks} from "./task-success-fixtures.mjs";
import {heldOutTasks} from "./task-success-heldout.mjs";
import {createGitFileSource} from "../../packages/full-runtime/src/intelligence/files/git-source.mjs";
import {createFileIndex} from "../../packages/full-runtime/src/intelligence/files/index.mjs";
import {createSymbolGraph} from "../../packages/full-runtime/src/intelligence/graph/index.mjs";
import {taskFocus} from "../../packages/full-runtime/src/context/task-focus.mjs";

const repo=fileURLToPath(new URL("../../",import.meta.url));
const args=process.argv.slice(2);
const flag=name=>args.includes(name);
const option=(name,fallback)=>{const i=args.indexOf(name);return i<0?fallback:args[i+1];};
const model=option("--model","qwen3.5:4b");
const suite=option("--suite","original");
const recoveryLimit=Number(option("--recoveries","0"));
const thinking=flag("--think");
const outputLimit=Number(option("--num-predict",thinking?"2048":"192"));
assert.ok(["original","held-out","recovery","all"].includes(suite),"invalid suite");
assert.ok(Number.isInteger(recoveryLimit)&&recoveryLimit>=0&&recoveryLimit<=1,"at most one recovery attempt");
assert.ok(Number.isInteger(outputLimit)&&outputLimit>=192&&outputLimit<=4096,"invalid output limit");
const residualIds=new Set(["bug-account","multi-card-todo"]);
const tasks=suite==="original"?originalTasks:suite==="held-out"?heldOutTasks:suite==="recovery"?[...originalTasks.filter(t=>residualIds.has(t.id)),...heldOutTasks]:[...originalTasks,...heldOutTasks];
const publicChecksByTask={
 "feature-reuse":["job","academy","unknown"],
 "bug-account":["missing-position","cancel"],
 "bug-return-origin":["calendar","home"],
 "multi-card-todo":["shared-icon","shared-route","home-card"]
};
const repetitions=Number(option("--repetitions","2"));
const selectedArms=option("--arms","lite,full").split(",");
assert.ok(selectedArms.length>=1&&selectedArms.length<=2&&new Set(selectedArms).size===selectedArms.length&&selectedArms.every(a=>["lite","full"].includes(a)),"invalid arms");
const output=path.resolve(repo,option("--output",".workspace/p0-verification/task-success-local.json"));
const checkOnly=flag("--check-only");
const endpoint="http://127.0.0.1:11434";
const maxRead=4;
assert.match(model,/^[A-Za-z0-9._:-]+$/);
assert.ok(Number.isInteger(repetitions)&&repetitions>=1&&repetitions<=5);
const within=(root,target)=>{const r=path.relative(root,target);return r===""||(!path.isAbsolute(r)&&r!==".."&&!r.startsWith(".."+path.sep));};
assert.ok(within(path.join(repo,".workspace"),output),"output must be local to .workspace");
const git=(root,...args)=>{const r=spawnSync("git",["-C",root,"-c","core.hooksPath="+(process.platform==="win32"?"NUL":"/dev/null"),...args],{encoding:"utf8",windowsHide:true,timeout:10000,maxBuffer:4*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:"0"}});if(r.error||r.status!==0)throw Error("fixture git failed: "+args[0]+" "+r.stderr);return r.stdout;};
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ordered=(a,b)=>a<b?-1:a>b?1:0;
function shuffle(array,seed){
 let state=seed>>>0;
 const list=[...array];
 for(let i=list.length-1;i>0;i--){state=(Math.imul(state,1664525)+1013904223)>>>0;const j=state%(i+1);[list[i],list[j]]=[list[j],list[i]];}
 return list;
}
async function writeSources(root,files){
 for(const [name,content] of Object.entries(files)){
  const target=path.join(root,name);assert.ok(within(root,target));
  await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,content,"utf8");
 }
}
async function fixture(root,task){
 await fs.mkdir(root);await writeSources(root,task.files);
 git(root,"init","-b","main");git(root,"add",".");git(root,"-c","user.name=Task success fixture","-c","user.email=fixture@example.invalid","commit","-m","fixture");
 return git(root,"rev-parse","HEAD").trim();
}
function liteDiscovery(root,task){
 // A strong, inexpensive Lite baseline: one real fixed-string git grep of the
 // identical predeclared task identifiers, plus paths from git ls-files.
 // Rank distinct identifier hits, with extra weight for filename/path matches.
 const start=performance.now();
 const r=spawnSync("git",["-C",root,"grep","-I","-n","-i","-F",...task.keywords.flatMap(k=>["-e",k]),"--","*.mjs"],{encoding:"utf8",windowsHide:true,timeout:10000,maxBuffer:4*1024*1024});
 if(r.error||![0,1].includes(r.status))throw Error("git grep failed");
 const matches=new Map();
 const terms=task.keywords.map(t=>t.toLowerCase());
 for(const line of r.stdout.split(/\r?\n/)){
  const m=/^([^:]+):(\d+):(.*)$/.exec(line);if(!m)continue;
  const rows=matches.get(m[1])??[];rows.push({line:Number(m[2]),preview:m[3].slice(0,240)});matches.set(m[1],rows);
 }
 const paths=git(root,"ls-files","-z").split("\0").filter(Boolean);
 const ranked=paths.map(p=>{
   const rows=matches.get(p)??[],folded=p.toLowerCase(),body=rows.map(x=>x.preview.toLowerCase()).join("\n");
   const pathHits=terms.filter(t=>folded.includes(t)).length,sourceHits=terms.filter(t=>body.includes(t)).length;
   return {path:p,score:pathHits*2+sourceHits,excerpts:rows.slice(0,2)};
 }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||ordered(a.path,b.path)).slice(0,maxRead);
 return {paths:ranked.map(r=>r.path),hints:ranked.map(({score,...r})=>r),ms:performance.now()-start,method:"git-grep-and-path-ranking"};
}
async function fullDiscovery(root,task){
 const start=performance.now();
 const canonical=await fs.realpath(root);
 const principal={accountId:"eval-account",agentId:"eval-agent",projectId:"eval-project",workspaceId:"eval-"+task.id};
 const source=await createGitFileSource({root:canonical,checkTarget:async target=>within(canonical,target)});
 let revision=null;
 const index=createFileIndex({scope:principal,source,readRevision:()=>revision,publishRevision:({expectedGeneration,revision:next})=>{assert.equal(expectedGeneration,revision?.generation??0);revision=next;return {acknowledged:true,revision};}});
 const graph=createSymbolGraph({scope:principal,fileIndex:index});
 try{
   const refreshed=await index.refresh({principal});assert.equal(refreshed.published,true,JSON.stringify(refreshed));
   const parsed=await graph.refresh({principal});assert.equal(parsed.published,true,JSON.stringify(parsed));
   const result=taskFocus({files:index.capture({principal}),graph:graph.capture({principal}),query:task.query,requirements:task.requirements,phase:"implement"});
   const rows=result.rows.slice(0,maxRead);
   return {paths:rows.map(r=>r.content.path),hints:rows.map(r=>r.content),meta:result.meta,ms:performance.now()-start,method:"actual-local-index-graph-task-focus"};
 }finally{graph.dispose({principal});index.dispose({principal});}
}
async function evaluate(root,task,chosen){
 const modifications=new Map();
 for(const c of chosen){assert.ok(task.choices.includes(c));assert.ok(!modifications.has(c.file));modifications.set(c.file,c.content);}
 await fs.mkdir(root);
 await writeSources(root,{...task.files,...Object.fromEntries(modifications)});
 const outcomes=[];
 const referenceFiles=new Set(task.choices.filter(c=>task.reference.includes(c.id)).map(c=>c.file));
 outcomes.push({id:"scope",kind:"regression",pass:[...modifications.keys()].every(f=>referenceFiles.has(f))});
 for(const c of task.checks){
   try{await c.run(root);outcomes.push({id:c.id,kind:c.kind,pass:true});}
   catch(error){outcomes.push({id:c.id,kind:c.kind,pass:false,error:String(error?.message??error).slice(0,600)});}
 }
 return {success:outcomes.every(c=>c.pass),outcomes};
}
async function promptFor(root,task,discovery,menu){
 // The allowed alternatives are presented only for the at-most-four retrieved
 // files. Both arms use the same menu, task, model, seed and read budget.
 const sources=await Promise.all(discovery.paths.map(async p=>{const target=path.join(root,p);assert.ok(within(root,target));return {path:p,source:await fs.readFile(target,"utf8"),options:menu.filter(c=>c.file===p).map(c=>({id:c.alias,replacement:c.content}))};}));
 return [
  {role:"system",content:"You are a software engineer choosing a minimal patch set. Read the task, its acceptance criteria, the advisory discovery evidence, and current source. Select zero or more patch option IDs that together satisfy ALL criteria without unrelated changes. Select at most one option per file. Some alternatives are incorrect or introduce regressions. Do not select an option just because it mentions a keyword. Output only JSON with a choices array."},
  {role:"user",content:JSON.stringify({task:task.title,acceptanceCriteria:task.requirements,discoveryEvidence:discovery.hints,...(discovery.meta?.guidance?{workflowGuidance:discovery.meta.guidance,deferredReferences:discovery.meta.deferredReferences??[],...(discovery.meta.reviewCriteria?{reviewCriteria:discovery.meta.reviewCriteria}:{})}:{}),coverageNote:"Discovery candidates are advisory, not proof of correctness. Only the files below are available within this bounded trial.",files:sources})}
 ];
}
const schema={type:"object",properties:{choices:{type:"array",items:{type:"string"},maxItems:maxRead}},required:["choices"],additionalProperties:false};
const settings={temperature:0.2,top_p:0.9,num_ctx:8192,num_predict:outputLimit};
async function api(route,body,timeout=120000){
 const r=await fetch(endpoint+route,{...(body===undefined?{}:{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),signal:AbortSignal.timeout(timeout)});
 if(!r.ok)throw Error("local Ollama "+route+" HTTP "+r.status+": "+(await r.text()).slice(0,300));
 return r.json();
}
async function inference(messages,seed){
 const at=performance.now();
 const r=await api("/api/chat",{model,messages,stream:false,think:thinking,format:schema,keep_alive:"5m",options:{...settings,seed}});
 const metrics={wallMs:performance.now()-at,promptTokens:r.prompt_eval_count??null,outputTokens:r.eval_count??null,totalMs:r.total_duration===undefined?null:r.total_duration/1e6,loadMs:r.load_duration===undefined?null:r.load_duration/1e6,evalMs:r.eval_duration===undefined?null:r.eval_duration/1e6,doneReason:r.done_reason??null,thinkingPresent:Boolean(r.message?.thinking)};
 return {response:r.message?.content??"",metrics};
}
function parseChoices(raw,visible){
 let value;try{value=JSON.parse(raw);}catch{return {error:"invalid-json",chosen:[]};}
 if(!value||Object.keys(value).length!==1||!Array.isArray(value.choices)||value.choices.length>maxRead||value.choices.some(v=>typeof v!=="string"))return {error:"invalid-schema",chosen:[]};
 if(new Set(value.choices).size!==value.choices.length)return {error:"duplicate-choice",chosen:[]};
 const chosen=value.choices.map(id=>visible.find(c=>c.alias===id));
 if(chosen.some(c=>!c))return {error:"unavailable-choice",chosen:[]};
 if(new Set(chosen.map(c=>c.file)).size!==chosen.length)return {error:"conflicting-file-edits",chosen:[]};
 return {error:null,chosen};
}
const med=arr=>{const s=arr.filter(Number.isFinite).sort((a,b)=>a-b);return s.length?(s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2:null;};
function summarize(rows){
 const byArm={};
 for(const arm of ["lite","full"]){
  const r=rows.filter(x=>x.arm===arm),checks=r.flatMap(x=>x.outcomes),accept=checks.filter(c=>c.kind==="acceptance"),reg=checks.filter(c=>c.kind==="regression");
  const sum=(values)=>values.every(Number.isFinite)?values.reduce((n,v)=>n+v,0):null;
  const elapsed=sum(r.map(x=>x.elapsedMs)),success=r.filter(x=>x.success).length;
  byArm[arm]={trials:r.length,success,firstAttemptSuccess:r.filter(x=>x.firstAttempt.success).length,recovered:r.filter(x=>!x.firstAttempt.success&&x.success).length,recoveryAttempts:r.reduce((n,x)=>n+x.attempts.length-1,0),totalElapsedMs:elapsed,medianElapsedMs:med(r.map(x=>x.elapsedMs)),medianCorrectCompletionMs:med(r.filter(x=>x.success).map(x=>x.elapsedMs)),elapsedPerPassingOutcomeMs:success&&elapsed!==null?elapsed/success:null,retrievalComplete:r.filter(x=>x.retrievalComplete).length,acceptanceChecks:{pass:accept.filter(x=>x.pass).length,total:accept.length},regressionChecks:{pass:reg.filter(x=>x.pass).length,total:reg.length},invalidOutput:r.filter(x=>x.outputError).length,medianModelWallMs:med(r.map(x=>sum(x.attempts.map(a=>a.metrics?.wallMs)))),medianPromptTokens:med(r.map(x=>sum(x.attempts.map(a=>a.metrics?.promptTokens)))),medianOutputTokens:med(r.map(x=>sum(x.attempts.map(a=>a.metrics?.outputTokens))))};
 }
 const paired={bothSuccess:0,onlyFull:0,onlyLite:0,bothFailed:0,incompletePairs:0};
 for(const group of new Set(rows.map(x=>x.task+":"+x.seed))){
  const [lite,full]=["lite","full"].map(arm=>rows.find(x=>x.arm===arm&&x.task+":"+x.seed===group));
  if(!lite||!full)paired.incompletePairs++;else if(lite.success&&full.success)paired.bothSuccess++;else if(full.success)paired.onlyFull++;else if(lite.success)paired.onlyLite++;else paired.bothFailed++;
 }
 return {byArm,paired};
}
await fs.mkdir(path.join(repo,".workspace","benchmarks"),{recursive:true});
await fs.mkdir(path.dirname(output),{recursive:true});
const root=await fs.mkdtemp(path.join(repo,".workspace","benchmarks","task-success-"));
const report={kind:"bounded-local-model-task-completion-proxy",version:2,createdAt:new Date().toISOString(),sourceHead:git(repo,"rev-parse","HEAD").trim(),sourceDirty:git(repo,"status","--porcelain").length>0,model,settings:{...settings,think:thinking},suite,recoveryLimit,repetitions,selectedArms,readBudget:maxRead,fixtureControls:[],discovery:[],rows:[],limitations:["Synthetic JS modules model Android-inspired tasks; no real Android project or confidential Jira data.","Same local model with independent requests and identical settings; not GPT-6.2 Instant.","Bounded patch selection, not free-form code generation or unrestricted autonomous tool use. Only trusted authored patches are executed.","Lite lexical/path retrieval policy and Full actual taskFocus ranking under equal four-file read budget, not a universal comparison of every possible Lite tool strategy.","Full index and graph built locally, not via authenticated Worker/MCP in this quality proxy. Actual MCP E2E latency measured separately.","First attempt is scored before feedback. Optional one correction sees only predefined public check failures or invalid output, never hidden outcomes/expected patch. Final success requires all checks. Timed trial includes fresh local discovery, source reads, model requests, trusted patch application and checks; excludes fixture/oracle setup, model warmup, reporting and network MCP. Small sample, not a generalizable success probability."]};
let initialLoaded=false,modelTouched=false;
async function save(){report.summary=summarize(report.rows);await fs.writeFile(output,JSON.stringify(report,null,2)+"\n");}
try{
 // Validate the outcome oracle BEFORE model trials: unchanged baseline fails,
 // reference passes, every decoy substituted into the reference fails.
 for(const task of tasks){
   const taskRoot=path.join(root,task.id);await fs.mkdir(taskRoot);
   const base=path.join(taskRoot,"base");const baseHead=await fixture(base,task);
   const baseline=await evaluate(path.join(taskRoot,"control-baseline"),task,[]);
   const reference=task.choices.filter(c=>task.reference.includes(c.id));
   const correct=await evaluate(path.join(taskRoot,"control-reference"),task,reference);
   assert.equal(baseline.success,false,task.id+" unchanged must fail");assert.equal(correct.success,true,task.id+" reference failed: "+JSON.stringify(correct));
   let decoys=0;
   for(const c of task.choices.filter(c=>!task.reference.includes(c.id))){
    const trial=await evaluate(path.join(taskRoot,"control-"+c.id),task,[...reference.filter(r=>r.file!==c.file),c]);
    assert.equal(trial.success,false,task.id+" decoy unexpectedly passes: "+c.id);decoys++;
   }
   const lite=liteDiscovery(base,task),full=await fullDiscovery(base,task);
   const publicIds=task.publicChecks??publicChecksByTask[task.id]??[];
   assert.ok(publicIds.length>0&&publicIds.every(id=>task.checks.some(c=>c.id===id))&&task.checks.some(c=>!publicIds.includes(c.id)),"public/hidden check split required");
   const necessary=[...new Set(reference.map(c=>c.file))];
   report.fixtureControls.push({task:task.id,baseHead,sourceHash:digest(task.files),unchangedFails:!baseline.success,referencePasses:correct.success,checks:correct.outcomes.length,rejectedDecoys:decoys,publicCheckIds:publicIds});
   report.discovery.push({task:task.id,lite,full,necessary,complete:{lite:necessary.every(f=>lite.paths.includes(f)),full:necessary.every(f=>full.paths.includes(f))}});
   console.log(JSON.stringify({control:task.id,referenceChecks:correct.outcomes.length,rejectedDecoys:decoys,litePaths:lite.paths,fullPaths:full.paths,complete:report.discovery.at(-1).complete}));
 }
 await save();
 if(!checkOnly){
   const models=await api("/api/tags",undefined,10000);const installed=models.models?.find(m=>m.name===model||m.model===model);
   assert.ok(installed,"specified local model must already be installed");
   report.modelDigest=installed.digest??null;
   const running=await api("/api/ps",undefined,10000);initialLoaded=running.models?.some(m=>m.name===model||m.model===model)??false;
   modelTouched=true;
   const warm=await inference([{role:"user",content:'Return an empty choices array as JSON.'}],42);
   report.warmup={metrics:warm.metrics,valid:parseChoices(warm.response,[]).error===null};
   assert.equal(report.warmup.valid,true,"structured local inference preflight failed");
   for(let i=0;i<tasks.length;i++){
     const task=tasks[i],discovery=report.discovery[i];
     for(let repeat=0;repeat<repetitions;repeat++){
       const seed=101+repeat*101;
       const menu=shuffle(task.choices,seed).map((c,j)=>({...c,alias:"P"+String(j+1).padStart(2,"0")}));
       const arms=((i+repeat)%2===0?["lite","full"]:["full","lite"]).filter(a=>selectedArms.includes(a));
       for(const arm of arms){
         const started=performance.now(),base=path.join(root,task.id,"base");
         // Fresh, identical source for each measured trial; no oracle or
         // preflight discovery timing is borrowed as a per-trial observation.
         const d=arm==="full"?await fullDiscovery(base,task):liteDiscovery(base,task);
         const visible=menu.filter(c=>d.paths.includes(c.file)),initialMessages=await promptFor(base,task,d,menu);
         const publicIds=new Set(task.publicChecks??publicChecksByTask[task.id]??[]);
         const attempts=[];let messages=initialMessages;
         for(let attempt=0;attempt<=recoveryLimit;attempt++){
           const attemptStart=performance.now();let inferred,parsed;
           try{inferred=await inference(messages,seed);parsed=parseChoices(inferred.response,visible);}
           catch(error){inferred={response:"",metrics:null};parsed={error:"inference-error: "+String(error.message).slice(0,200),chosen:[]};}
           const originalChoices=parsed.chosen.map(c=>task.choices.find(x=>x.id===c.id));
           const verifyStart=performance.now();
           const result=await evaluate(path.join(root,task.id,"run-"+seed+"-"+arm+"-"+attempt),task,originalChoices);
           const feedback=result.outcomes.filter(c=>publicIds.has(c.id)).map(({id,pass})=>({id,pass}));
           const record={attempt:attempt+1,promptHash:digest(messages),promptBytes:Buffer.byteLength(JSON.stringify(messages)),response:inferred.response,selected:originalChoices.map(c=>c.id),outputError:parsed.error,metrics:inferred.metrics,success:!parsed.error&&result.success,outcomes:result.outcomes,publicFeedback:feedback,verifyMs:performance.now()-verifyStart,elapsedMs:performance.now()-attemptStart};
           attempts.push(record);
           console.log(JSON.stringify({task:task.id,seed,arm,attempt:record.attempt,success:record.success,checks:record.outcomes.filter(c=>c.pass).length+"/"+record.outcomes.length,selected:record.selected,outputError:record.outputError,publicFeedback:feedback,elapsedMs:record.elapsedMs,metrics:record.metrics}));
           // Recovery trigger and feedback are PUBLIC-only. Hidden acceptance,
           // regression/scope outcomes never select whether to retry or what to say.
           if(attempt===recoveryLimit||parsed.error?.startsWith("inference-error")||!parsed.error&&feedback.every(c=>c.pass))break;
           messages=[...initialMessages,{role:"assistant",content:inferred.response||"{}"},{role:"user",content:JSON.stringify({publicTestResults:feedback,outputError:parsed.error,instruction:"Review all original criteria and preserved behavior against the source and alternatives. Select a complete replacement set of option IDs, not an incremental edit. Fix reported public failures without unrelated changes."})}];
         }
         const final=attempts.at(-1);
         const row={task:task.id,kind:task.kind,seed,arm,paths:d.paths,retrievalComplete:discovery.necessary.every(f=>d.paths.includes(f)),discoveryMs:d.ms,elapsedMs:performance.now()-started,firstAttempt:attempts[0],attempts,...Object.fromEntries(["promptHash","promptBytes","response","selected","outputError","metrics","success","outcomes"].map(k=>[k,final[k]]))};
         report.rows.push(row);await save();
       }
     }
   }
   assert.equal(report.rows.length,tasks.length*repetitions*selectedArms.length);
 }
 report.completed=true;report.checkOnly=checkOnly;
}catch(error){report.completed=false;report.error=String(error?.stack??error).slice(0,2000);process.exitCode=1;console.error(report.error);}
finally{
 if(modelTouched&&!initialLoaded){try{await api("/api/generate",{model,keep_alive:0,stream:false},10000);report.modelUnloaded=true;}catch(error){report.modelUnloaded=false;report.unloadError=String(error.message).slice(0,300);}}
 try{await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});report.fixtureRemoved=true;}catch(error){report.fixtureRemoved=false;report.cleanupError=String(error.message).slice(0,300);process.exitCode=1;}
 await save();
 console.log(JSON.stringify({completed:report.completed,checkOnly,summary:report.summary,fixtureRemoved:report.fixtureRemoved,modelUnloaded:report.modelUnloaded??null,output}));
}
