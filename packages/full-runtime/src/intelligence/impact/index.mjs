import {validateRevision,validateWorkspaceBinding} from "../../../../full-contracts/index.mjs";
import {eligiblePath} from "../files/git-source.mjs";
const sameScope=(a,b)=>["accountId","agentId","projectId","workspaceId"].every(k=>a?.[k]===b?.[k]);
const sameRevision=(a,b)=>a&&b&&a.workspaceId===b.workspaceId&&a.generation===b.generation&&a.fingerprint===b.fingerprint;
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const bound=(v,d,m)=>Number.isSafeInteger(v)&&v>0&&v<=m?v:d;
export const testPath=p=>/(^|\/)(?:test|tests|__tests__|androidTest|spec|testFixtures)(\/|$)|\.(?:test|spec)\.[^.]+$|(?:Test|Tests)\.(?:kt|java)$/.test(p);
// Conservative naming fallback for same-package Android tests and
// colocated JS/TS tests, distinct from an observed dependency edge.
export function testAssociation(p,isTest){
  const android=p.match(/^((?:.*\/)?src)\/(?:main|test|androidTest|testFixtures)\/(?:java|kotlin)\/(.+)\.(?:kt|java)$/);
  if(android)return "android:"+android[1]+"/"+(isTest?android[2].replace(/Tests?$/,""):android[2]);
  if(/\.(?:[cm]?[jt]s|jsx|tsx)$/.test(p)){
    const stem=p.replace(/\.(?:[cm]?[jt]s|jsx|tsx)$/,"");
    return "js:"+ (isTest?stem.replace(/(^|\/)__tests__\//,"$1").replace(/\.(?:test|spec)$/,""):stem);
  }
  return null;
}
const configPath=p=>/(?:^|\/)(?:package(?:-lock)?\.json|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|libs\.versions\.toml|tsconfig[^/]*\.json|\.gitignore|\.gitattributes|AndroidManifest\.xml|Cargo\.toml|Cargo\.lock|wrangler[^/]*\.toml)$/.test(p);
function manifest(view,scope){
  assert(view&&sameScope(view.scope,scope)&&Array.isArray(view.files)&&view.files.length<=50000,"full_impact_scope_or_manifest");
  const revision=validateRevision(view.revision);
  assert(revision.workspaceId===scope.workspaceId,"full_impact_revision_scope");
  const entries=new Map();
  for(const file of view.files){
    assert(eligiblePath(file.path)&&typeof file.fingerprint==="string"&&/^sha256:[a-f0-9]{64}$/.test(file.fingerprint)&&!entries.has(file.path),"full_impact_invalid_manifest");
    entries.set(file.path,file.fingerprint);
  }
  return {revision,entries,current:view.state==="current"&&revision.coverage==="complete",state:view.state};
}
function changes(before,after,max){
  const rows=[];let truncated=false;
  for(const p of new Set([...before.entries.keys(),...after.entries.keys()].sort())){
    const old=before.entries.get(p),next=after.entries.get(p);
    if(old===next)continue;
    if(rows.length>=max){truncated=true;break;}
    rows.push({path:p,kind:old&&next?"modified":old?"removed-from-observed-manifest":"added-to-observed-manifest",before:old??null,after:next??null});
  }
  return {rows,truncated};
}
function graphMap(graph,manifest,scope){
  if(!graph||!sameScope(graph.scope,scope)||!sameRevision(graph.revision,manifest.revision)||!["syntax-only","partial"].includes(graph.state))return null;
  const incoming=new Map();
  for(const edge of (graph.edges??[]).slice(0,60000)){
    const candidates=edge.to?[edge.to]:edge.candidates??[];
    for(const target of candidates.slice(0,32)){
      if(!manifest.entries.has(target)||!manifest.entries.has(edge.from)||manifest.entries.get(edge.from)!==edge.source?.fingerprint)continue;
      const rows=incoming.get(target)??[];
      rows.push(edge);incoming.set(target,rows);
    }
  }
  return {incoming,partial:graph.coverage!=="syntax-only"||graph.truncated===true,limitations:graph.limitations??[],symbols:graph.symbols??[]};
}
function traverse(graph,roots,{depth,maxNodes,maxEdges}){
  if(!graph)return {consumers:[],truncated:false};
  const seen=new Set(roots),queue=roots.map(path=>({path,level:0})),consumers=[];
  let considered=0,truncated=false;
  for(let i=0;i<queue.length;i++){
    const {path,level}=queue[i],rows=graph.incoming.get(path)??[];
    if(level>=depth){if(rows.length)truncated=true;continue;}
    for(const edge of rows){
      if(++considered>maxEdges){truncated=true;break;}
      if(seen.has(edge.from))continue;
      if(seen.size>=maxNodes){truncated=true;break;}
      seen.add(edge.from);
      const value={path:edge.from,level:level+1,via:path,resolution:edge.resolution,evidence:edge.source};
      consumers.push(value);queue.push(value);
    }
    if(considered>maxEdges||seen.size>=maxNodes&&truncated)break;
  }
  return {consumers,truncated};
}
// Compare observed literal import signatures only. Line moves alone are
// irrelevant; missing edges under partial coverage are not proof of removal.
// No second parser, filesystem read, or runtime-usage inference.
function importChanges(beforeGraph,afterGraph,before,after,paths,changesTruncated){
  const roots=new Set(paths),limit=2048;
  function capture(graph,manifest){
    const found=new Map(),edges=graph.edges??[];let truncated=false;
    for(const edge of edges.slice(0,60000)){
      if(!roots.has(edge.from)||manifest.entries.get(edge.from)!==edge.source?.fingerprint||
         !manifest.entries.has(edge.from)||typeof edge.specifier!=="string")continue;
      const candidates=edge.to?[edge.to]:edge.candidates??[],targetsTruncated=candidates.length>32;
      const targets=[...new Set(candidates.slice(0,32).filter(p=>manifest.entries.has(p)))].sort();
      if(targetsTruncated)truncated=true;
      const row={from:edge.from,specifier:edge.specifier,resolution:edge.resolution,targets,...(targetsTruncated?{targetsTruncated:true}:{})};
      const key=JSON.stringify(row);
      if(found.has(key))continue;
      if(found.size>=limit){truncated=true;continue;}
      found.set(key,row);
    }
    return {found,truncated:truncated||edges.length>60000};
  }
  const old=capture(beforeGraph,before),next=capture(afterGraph,after);
  const rows=[],result={state:"observed-only",added:0,removed:0,changes:rows,truncated:Boolean(changesTruncated)||old.truncated||next.truncated,meaning:"Review changed imports against intended shared contracts; partial graph is not proof of use, removal or correctness."};
  let bytes=512;
  for(const [kind,left,right] of [["added",next.found,old.found],["removed-from-observations",old.found,next.found]]){
    for(const key of [...left.keys()].sort()){
      if(right.has(key))continue;
      result[kind==="added"?"added":"removed"]++;
      const item={kind,...left.get(key)},cost=Buffer.byteLength(JSON.stringify(item))+2;
      if(rows.length>=16||bytes+cost>4096){result.truncated=true;continue;}
      rows.push(item);bytes+=cost;
    }
  }
  return result;
}

/** Trusted adapter supplies authorized binding + immutable index/graph captures.
 * Diff is between observed content fingerprints, not a caller-specified git cwd.
 * No operation executes here; mandatory checks are preserved verbatim.
 */
export function analyzeImpact({scope,binding,base,current,baseGraph,currentGraph,proposedPaths,proposedSymbolIds=[],mandatoryChecks=[],limits={}}){
  assert(scope&&["accountId","agentId","projectId","workspaceId"].every(k=>typeof scope[k]==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(scope[k])),"full_impact_scope_required");
  const b=validateWorkspaceBinding(binding);
  assert(b.workspaceId===scope.workspaceId&&b.state==="ready"&&b.workspaceKind==="git","full_impact_binding_required");
  const before=manifest(base,scope),after=manifest(current,scope);
  assert(before.revision.generation<after.revision.generation||sameRevision(before.revision,after.revision),"full_impact_reversed_or_conflicting_revision");
  const mode=proposedPaths!==undefined||proposedSymbolIds.length?"pre-change":"post-change";
  const maxChanges=bound(limits.maxChanges,256,1024),depth=bound(limits.depth,3,8),maxNodes=bound(limits.maxNodes,512,2048),maxEdges=bound(limits.maxEdges,1024,4096);
  assert(Array.isArray(mandatoryChecks)&&mandatoryChecks.length<=128,"full_impact_required_checks_limit");
  const oldGraph=graphMap(baseGraph,before,scope),newGraph=graphMap(currentGraph,after,scope);
  let diff=changes(before,after,maxChanges),unknownSymbols=[];
  if(mode==="pre-change"){
    assert(Array.isArray(proposedPaths??[])&&(proposedPaths??[]).length<=maxChanges&&(proposedPaths??[]).every(eligiblePath)&&Array.isArray(proposedSymbolIds)&&proposedSymbolIds.length<=128,"full_impact_invalid_proposal");
    const ids=new Set(proposedSymbolIds),paths=new Set(proposedPaths??[]);
    for(const symbol of newGraph?.symbols??[])if(ids.delete(symbol.id)&&after.entries.get(symbol.source.path)===symbol.source.fingerprint)paths.add(symbol.source.path);
    unknownSymbols=[...ids];
    const rows=[...paths].sort().slice(0,maxChanges).map(path=>({path,kind:"proposed",before:before.entries.get(path)??null,after:after.entries.get(path)??null}));
    diff={rows,truncated:paths.size>maxChanges};
  }
  const roots=diff.rows.map(r=>r.path);
  const old=traverse(oldGraph,roots,{depth,maxNodes,maxEdges}),next=traverse(newGraph,roots,{depth,maxNodes,maxEdges});
  const consumers=new Map();
  for(const [origin,rows] of [["base",old.consumers],["current",next.consumers]])for(const row of rows){
    const key=row.path+"\0"+origin;
    consumers.set(key,{...row,origin});
  }
  const observed=[...consumers.values()].sort((a,b)=>a.level-b.level||a.path.localeCompare(b.path)||a.origin.localeCompare(b.origin));
  const tests=new Map();
  for(const p of roots)if(testPath(p))tests.set(p,{path:p,reason:"changed or proposed test path"});
  for(const row of observed)if(testPath(row.path)&&after.entries.has(row.path))tests.set(row.path,{path:row.path,reason:"observed bounded module consumer",evidence:row.evidence});
  const rootAssociations=new Set(roots.filter(p=>!testPath(p)).map(p=>testAssociation(p,false)).filter(Boolean));
  if(rootAssociations.size)for(const p of after.entries.keys()){
    if(!tests.has(p)&&testPath(p)&&rootAssociations.has(testAssociation(p,true)))tests.set(p,{path:p,reason:"same module/package or colocated test naming candidate; no dependency edge inferred"});
  }
  const reasons=[];
  if(tests.size>128)reasons.push("test candidate budget reached");
  if(!before.current||!after.current)reasons.push("partial or stale file manifest");
  if(!oldGraph||!newGraph)reasons.push("matching base/current graph unavailable");
  if(oldGraph?.partial||newGraph?.partial)reasons.push("graph has unresolved or unsupported coverage");
  if(diff.truncated||old.truncated||next.truncated)reasons.push("change or traversal budget reached");
  if(unknownSymbols.length)reasons.push("proposed symbol missing at current revision");
  if(roots.some(p=>configPath(p)))reasons.push("configuration or dependency changes may affect unobserved consumers");
  if(roots.some(p=>!before.entries.has(p)&&!after.entries.has(p)))reasons.push("proposed path absent from observed manifests");
  // Even syntax-only graph is not semantic/runtime proof.
  reasons.push("DI, reflection, generated code, dynamic dispatch and semantic references are not fully resolved");
  const contractCandidates=[];
  const relevant=new Set(roots);
  for(const [origin,graph] of [["base",oldGraph],["current",newGraph]])for(const symbol of graph?.symbols??[]){
    if(contractCandidates.length>=128)break;
    if(relevant.has(symbol.source.path)&&["function","class","interface","type","enum","method","object","fun"].includes(symbol.kind))
      contractCandidates.push({origin,name:symbol.name,kind:symbol.kind,source:symbol.source,confidence:"candidate; visibility and signature change not inferred"});
  }
  const observedImportChanges=mode==="post-change"&&roots.length&&oldGraph&&newGraph?importChanges(baseGraph,currentGraph,before,after,roots,diff.truncated):null;
  if(observedImportChanges?.truncated)reasons.push("observed import change budget reached");
  return {mode,...(observedImportChanges?{observedImportChanges}:{}),baseRevision:before.revision,currentRevision:after.revision,attribution:["shared","main"].includes(b.mode)?"workspace-wide":"isolated-workspace",changes:diff.rows,consumers:observed.slice(0,maxNodes),truncated:diff.truncated||old.truncated||next.truncated||observed.length>maxNodes||tests.size>128||Boolean(observedImportChanges?.truncated),contractCandidates,testCandidates:[...tests.values()].slice(0,128),mandatoryChecks:structuredClone(mandatoryChecks),unknownSymbols,coverage:"partial",assessment:observed.length?"observed-consumers":"no-observed-consumers-with-insufficient-coverage",riskReasons:[...new Set(reasons)],limitations:["Observed manifest difference includes dirty/untracked files when covered; removal from a partial manifest is not proof of filesystem deletion.","Test candidates are advisory; no runtime correctness or session ownership inferred."]};
}
