import {testPath,testAssociation} from "../intelligence/impact/index.mjs";

// Deterministic bounded retrieval, not an LLM, semantic search or proof of reuse.
// Use identifiers in supplied Jira/Flowly text, never fetch a tracker or treat
// source text as instructions. Keep the scope entirely within the admitted index.
const STOP=new Set("the and for with from into this that should must can will when then where what how not use using add fix bug feature task implement implementation change update issue jira flowly ticket android kotlin java file code existing reuse review test tests src main please able make need ensure true false null undefined".split(" "));
const order=(a,b)=>a<b?-1:a>b?1:0;
const sameRevision=(a,b)=>a&&b&&a.workspaceId===b.workspaceId&&a.generation===b.generation&&a.fingerprint===b.fingerprint;
const words=value=>{
  const raw=String(value??"").replace(/\b[A-Z][A-Z0-9]{1,12}-\d+\b/g,"").match(/[A-Za-z_$][A-Za-z0-9_$]*/g)??[];
  return [...new Set(raw.flatMap(w=>[w,...w.replace(/([A-Z]+)([A-Z][a-z])/g,"$1 $2").replace(/([a-z0-9])([A-Z])/g,"$1 $2").split(/[\s_$]+/)]).map(w=>w.toLowerCase()).filter(w=>w.length>=3&&w.length<=96&&!STOP.has(w)))];
};
const score=(value,terms)=>words(value).reduce((n,w)=>n+(terms.get(w)??0),0);
// A source-set/name hint is not runtime reachability, and must never be an
// authorization or exclusion rule. Ordinary package names remain neutral.
const REFERENCE_TOKENS=new Set("legacy preview demo sample samples fixture fixtures archive deprecated mock mocks".split(" "));
const pathTokens=value=>value.replace(/([A-Z]+)([A-Z][a-z])/g,"$1 $2").replace(/([a-z0-9])([A-Z])/g,"$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
function referenceKind(path){
  if(testPath(path))return "test";
  const parts=path.split("/"),stem=parts.pop().replace(/\.[^.]+$/,"");
  return [...parts.flatMap(pathTokens),...pathTokens(stem)].find(w=>REFERENCE_TOKENS.has(w))??null;
}
function explicitlyMentioned(path,hint,query,queryTokens){
  if(!hint)return false;
  const stem=path.split("/").at(-1).replace(/\.[^.]+$/,"");
  // Match a distinct filename/path or a named reference source set. Do not
  // interpret a shared basename alone as an explicit request for its legacy twin.
  return query.toLowerCase().includes(path.toLowerCase())||
    (pathTokens(stem).includes(hint)&&queryTokens.has(stem.toLowerCase()))||
    (hint==="test"?["test","tests","androidtest"].some(t=>queryTokens.has(t)):queryTokens.has(hint));
}
function observedImport(edge,targets){
  return edge.resolution==="relative-path"&&typeof edge.to==="string"||
    edge.resolution==="candidate"&&targets.length===1&&typeof edge.specifier==="string"&&!edge.specifier.endsWith(".*");
}
const implementationGuidance="Inspect implementation candidates before edits; comparison/test references are advisory. Trace live callers, preserve constraints and review each criterion, including error and cancellation branches. Unverified criteria remain unresolved; claim success only from observed checks.";

function queryTerms(query,requirements,recorded){
  const terms=new Map(),limit=24;
  const add=(word,weight)=>{
    if(terms.has(word))terms.set(word,Math.max(terms.get(word),weight));
    else if(terms.size<limit)terms.set(word,weight);
  };
  // Reserve a bounded share across early and late criteria; otherwise a long
  // title or the first requirement can consume every search term.
  const reserved=requirements.length?Math.min(12,Math.max(6,requirements.length*2)):0;
  const title=words(query);
  for(const word of title.slice(0,limit-reserved))add(word,5);
  const allGroups=requirements.map(words).filter(group=>group.length);
  const slots=limit-terms.size;
  const groups=allGroups.length>slots&&slots>1
    ?Array.from({length:slots},(_,index)=>allGroups[Math.round(index*(allGroups.length-1)/(slots-1))])
    :allGroups;
  const depth=Math.max(0,...groups.map(group=>group.length));
  for(let index=0;index<depth&&terms.size<limit;index++)
    for(const group of groups)if(group[index])add(group[index],3);
  for(const word of title)if(terms.size<limit)add(word,5);
  for(const value of recorded)for(const word of words(value))if(terms.size<limit)add(word,2);
  return terms;
}
function preview(file,offset){
  if(!Number.isSafeInteger(offset)||offset<0||offset>=file.text.length)return null;
  const start=offset===0?0:file.text.lastIndexOf("\n",offset-1)+1;
  let end=file.text.indexOf("\n",offset);if(end<0)end=file.text.length;
  const snippetStart=Math.max(start,offset-64);
  let line=1;for(let p=file.text.indexOf("\n");p>=0&&p<start;p=file.text.indexOf("\n",p+1))line++;
  return {line,preview:file.text.slice(snippetStart,Math.min(end,snippetStart+240)).trim().toWellFormed()};
}
// Exact identifier anchors are navigation hints, never semantic requirement
// coverage. IDs refer to the caller's unique requirements in input order.
function requirementHints(requirements){
  const unique=[...new Set(requirements)],byName=new Map(),preserve=[];
  for(let i=0;i<unique.length;i++){
    const req=unique[i];
    if(/\b(?:preserve|keep|never|must not|do not|without|still|unchanged|remain|only|cancel(?:lation|led|ed)?)\b|ห้าม|ไม่กระทบ|เหมือนเดิม|ยกเลิก|ต้องไม่/iu.test(req))preserve.push(i+1);
    const names=new Set((req.match(/[A-Za-z_$][A-Za-z0-9_$]*/g)??[]).map(x=>x.toLowerCase()).filter(x=>x.length>=3&&x.length<=96&&!STOP.has(x)));
    for(const name of names){const ids=byName.get(name)??[];ids.push(i+1);byName.set(name,ids);}
  }
  return {count:unique.length,preserve,byName};
}
// Summaries describe exact navigation anchors, never implementation coverage.
// Context composition reuses this after byte trimming, so omitted source rows
// cannot remain represented as delivered criterion evidence.
export function criterionAnchorSummary(count,contents){
  const anchored=new Set();
  for(const content of contents)for(const ids of [content.pathCriteria,content.declaration?.criteria,...(content.declarationAnchors??[]).map(anchor=>anchor.criteria)]){
    for(const value of ids??[])if(Number.isSafeInteger(value)&&value>=1&&value<=count)anchored.add(value);
  }
  return {anchored:[...anchored].sort((a,b)=>a-b),unanchored:Array.from({length:count},(_,i)=>i+1).filter(value=>!anchored.has(value))};
}
function nearbyControlFlow(file,anchors,expanded){
  const maxWindows=expanded?5:3,maxRows=expanded?4:2,windows=[],seenLines=new Set();
  for(const anchor of anchors){
    const excerpt=preview(file,anchor.offset);
    if(!excerpt||seenLines.has(excerpt.line))continue;
    seenLines.add(excerpt.line);windows.push({...anchor,line:excerpt.line});
  }
  const result=new Map();
  for(const [priority,anchor] of windows.slice(0,maxWindows).entries()){
    const start=anchor.offset===0?0:file.text.lastIndexOf("\n",anchor.offset-1)+1;
    for(const [i,line] of file.text.slice(start,start+1800).split("\n").slice(0,14).entries()){
      if(/^\s*(?:\/\/|\*|#)/.test(line))continue;
      const control=/\b(?:if|when|else|catch|finally|throw|require|check)\b/.exec(line);
      const fallback=/\?\?|\?:|\|\|/.exec(line),conditional=/\?(?![?.:]).+?:/.exec(line);
      const operator=fallback??conditional;
      if(!control&&!(operator&&/\breturn\b|=>|=/.test(line)))continue;
      const syntax=[...(control?["control-keyword"]:[]),...(/&&|\|\|/.test(line)?["compound-operator"]:[]),...(fallback?["fallback-operator"]:[]),...(conditional?["conditional-operator"]:[])];
      const trimmed=line.trim(),matchAt=Math.max(0,(control??operator).index-line.indexOf(trimmed)),from=Math.max(0,matchAt-48);
      const row={line:anchor.line+i,preview:trimmed.slice(from,from+160).toWellFormed(),anchor:{name:anchor.name,kind:anchor.kind,line:anchor.line},syntax,...(from||trimmed.length>160?{previewTruncated:true}:{})};
      const old=result.get(row.line);
      // Overlapping windows identify the closest observed declaration. This is
      // lexical proximity, not a claim about the enclosing function or branch.
      if(!old||i<old.distance)result.set(row.line,{row,priority,distance:i,criterion:Boolean(anchor.criteria?.length)});
    }
  }
  const ordinal=new Map(),ordered=[...result.values()].sort((a,b)=>a.priority-b.priority||a.row.line-b.row.line);
  for(const value of ordered){value.ordinal=ordinal.get(value.priority)??0;ordinal.set(value.priority,value.ordinal+1);}
  // Criterion-linked windows precede title-only windows. Within each group,
  // show one observation per declaration before additional lines from it.
  ordered.sort((a,b)=>Number(!a.criterion)-Number(!b.criterion)||a.ordinal-b.ordinal||a.priority-b.priority||a.row.line-b.row.line);
  return {rows:ordered.slice(0,maxRows).map(value=>value.row),omitted:Math.max(0,ordered.length-maxRows),anchorsOmitted:Math.max(0,windows.length-maxWindows)};
}
export function taskFocus({files,graph,query="",requirements=[],recorded=[],changedFiles=[],phase,detail="compact"}){
  const expanded=detail==="expanded",candidateLimit=expanded?12:6,criterionHints=requirementHints(requirements);
  const terms=queryTerms(query,requirements,recorded),queryTokens=new Set(query.toLowerCase().match(/[a-z0-9_$]+/g)??[]);
  const graphMatches=sameRevision(files?.revision,graph?.revision)&&["syntax-only","partial"].includes(graph.state);
  const state=files?.state??"missing",meta={state,coverage:files?.revision?.coverage??"unknown",graphCoverage:graphMatches?graph.coverage:"unknown",matchedFiles:0,selectedFiles:0,algorithm:"bounded-identifier/path/lexical-usage-candidates",candidateLimit,...(expanded?{detail:"expanded"}:{}),...(criterionHints.count?{reviewCriteria:{count:criterionHints.count,preserve:criterionHints.preserve,anchored:[],unanchored:Array.from({length:criterionHints.count},(_,i)=>i+1),basis:"selected-candidates",meaning:"1-based deduplicated input order; exact anchors and nearby syntax are navigation hints. Unanchored does not mean unmet; all criteria remain unverified."}}:{})};
  if(!files?.revision||!["current","partial"].includes(state))return {meta,rows:[]};
  const changed=new Set(changedFiles),review=["verify","test","review","resume","complete"].includes(phase);
  if(!terms.size&&!(review&&changed.size))return {meta,rows:[]};
  const byPath=new Map(files.files.map(f=>[f.path,f])),symbols=new Map(),anchors=new Map(),anchorKeys=new Map(),referenceKinds=new Map(files.files.map(f=>[f.path,referenceKind(f.path)]));
  if(graphMatches)for(const s of graph.symbols){
    if(byPath.get(s.source.path)?.fingerprint!==s.source.fingerprint)continue;
    const name=s.name.toLowerCase(),exact=queryTokens.has(name),criteria=s.kind!=="parameter"||exact?criterionHints.byName.get(name):undefined,base=score(s.name,terms);
    if(criteria||exact){
      const rows=anchors.get(s.source.path)??[];
      // Keep bounded distinct declarations; prioritise explicit criterion
      // matches over title-only matches, then stable source position.
      const anchor={name:s.name,kind:s.kind,line:s.source.line,offset:s.source.offset,...(criteria?{criteria}:{})};
      const keys=anchorKeys.get(s.source.path)??new Set(),key=anchor.name+"\0"+anchor.line;
      if(!keys.has(key)){
        keys.add(key);anchorKeys.set(s.source.path,keys);
        rows.push(anchor);rows.sort((a,b)=>Number(!a.criteria)-Number(!b.criteria)||(a.criteria?.[0]??0)-(b.criteria?.[0]??0)||a.offset-b.offset||order(a.name,b.name));
        if(rows.length>(expanded?8:4))rows.pop();
        anchors.set(s.source.path,rows);
      }
    }
    if(!base&&!criteria)continue;
    const rank=base+(exact?5:0)+(criteria?3:0);
    const previous=symbols.get(s.source.path);
    if(!previous||rank>previous.rank||(rank===previous.rank&&s.source.offset<previous.symbol.source.offset))symbols.set(s.source.path,{rank,exact,symbol:s});
  }
  const pattern=terms.size?new RegExp("(?<![A-Za-z0-9_$])(?:"+[...terms.keys()].sort((a,b)=>b.length-a.length||order(a,b)).map(w=>w.replaceAll("$","\\$")).join("|")+")(?![A-Za-z0-9_$])","gi"):null;
  const candidates=[];let scannedChars=0;
  for(const file of files.files){
    const basename=file.path.split("/").at(-1),pathRank=score(basename,terms)*4+score(file.path,terms),symbol=symbols.get(file.path);
    let lexical=0,offset=-1,best=0,bestLength=0;
    if(pattern&&typeof file.text==="string"&&scannedChars+file.text.length<=16*1024*1024){
      scannedChars+=file.text.length;pattern.lastIndex=0;const matched=new Set();
      for(let i=0;i<32;i++){
        const m=pattern.exec(file.text);if(!m)break;
        const term=m[0].toLowerCase(),weight=terms.get(term)??0;
        if(!matched.has(term)){matched.add(term);lexical+=weight;}
        if(weight>best||weight===best&&term.length>bestLength){best=weight;bestLength=term.length;offset=m.index;}
      }
    }
    const changedRank=changed.has(file.path)&&(review||pathRank||symbol||lexical)?12:0;
    const stem=basename.replace(/\.[^.]+$/,"").toLowerCase();
    const exact=Boolean(symbol?.exact||queryTokens.has(stem)||criterionHints.byName.has(stem)||(anchors.get(file.path)??[]).some(a=>a.criteria));
    const rank=pathRank+(symbol?.rank??0)*5+Math.min(lexical,20)+changedRank+(exact?12:0);
    if(!rank)continue;
    const hint=referenceKinds.get(file.path),explicit=explicitlyMentioned(file.path,hint,query,queryTokens),changedReview=review&&changed.has(file.path);
    candidates.push({file,symbol:symbol?.symbol,offset,rank,exact,hint,explicit,changedReview,consumers:new Set(),reasons:[...(exact?["exact task identifier"]:[]),...(pathRank?["identifier/path match"]:[]),...(symbol?["observed declaration candidate"]:[]),...(lexical?["lexical source match"]:[]),...(changedRank?["recorded changed path"]:[])]});
  }
  const candidateByPath=new Map(candidates.map(c=>[c.file.path,c]));
  // Count distinct observed source importers, not mentions, test-only usage,
  // wildcard imports, ambiguous targets, or preview-to-legacy links. The cap
  // keeps ranking work and per-file memory bounded even on dense graphs.
  if(graphMatches)for(const edge of graph.edges){
    if(!byPath.has(edge.from)||referenceKinds.get(edge.from)||byPath.get(edge.from).fingerprint!==edge.source?.fingerprint)continue;
    const targets=edge.to?[edge.to]:edge.candidates??[];
    if(!observedImport(edge,targets))continue;
    const candidate=candidateByPath.get(targets[0]);
    if(candidate&&candidate.file.path!==edge.from&&candidate.consumers.size<3)candidate.consumers.add(edge.from);
  }
  for(const c of candidates){
    c.reference=Boolean(c.hint&&!c.explicit&&!c.changedReview&&(!c.consumers.size||c.hint==="test"));
    c.role=c.reference?(c.hint==="test"?"test-reference":"comparison-reference"):
      c.consumers.size?"imported-implementation-candidate":c.hint?"inspect-named-source":c.exact||c.changedReview?"implementation-candidate":"related-source";
    c.rank+=c.consumers.size*12;
    if(c.consumers.size)c.reasons.push("non-reference source import candidates");
  }
  const compare=(a,b)=>Number(a.reference)-Number(b.reference)||b.rank-a.rank||order(a.file.path,b.file.path);
  candidates.sort(compare);
  const primary=candidates.filter(c=>!c.reference);
  // When a plausible primary match exists, leave comparison files out of the
  // default read shortlist. Report the deferral; when only weak/secondary
  // matches exist, fall back rather than conceal a possible real target.
  const defer=!expanded&&graphMatches&&primary.some(c=>c.exact||c.consumers.size||c.changedReview);
  const pool=defer?primary:candidates;
  const selected=pool.slice(0,candidateLimit),paths=new Set(selected.map(c=>c.file.path)),links=new Map(selected.map(c=>[c.file.path,[]]));
  const compareLink=(a,b)=>Number(Boolean(referenceKinds.get(a.path)))-Number(Boolean(referenceKinds.get(b.path)))||
    Number(!a.observedImport)-Number(!b.observedImport)||Number(a.direction!=="consumer")-Number(b.direction!=="consumer")||order(a.path,b.path)||a.line-b.line||order(a.resolution,b.resolution)||order(a.specifier??"",b.specifier??"")||Number(Boolean(a.specifierTruncated))-Number(Boolean(b.specifierTruncated))||Number(typeof a.specifier==="string")-Number(typeof b.specifier==="string");
  if(graphMatches)for(const edge of graph.edges){
    if(!byPath.has(edge.from)||byPath.get(edge.from).fingerprint!==edge.source?.fingerprint)continue;
    const targets=edge.to?[edge.to]:edge.candidates??[],direct=observedImport(edge,targets);
    for(const target of targets){
      if(!byPath.has(target)||target===edge.from)continue;
      for(const [p,other,direction] of [[edge.from,target,"dependency"],[target,edge.from,"consumer"]]){
        if(!paths.has(p))continue;
        const list=links.get(p),link={path:other,direction,resolution:edge.resolution,sourcePath:edge.from,line:edge.source.line,observedImport:direct,...(typeof edge.specifier==="string"?{specifier:edge.specifier.slice(0,160).toWellFormed(),...(edge.specifier.length>160?{specifierTruncated:true}:{})}:{})};
        const existing=list.findIndex(l=>l.path===other&&l.direction===direction);
        if(existing>=0){if(compareLink(link,list[existing])>=0)continue;list.splice(existing,1);}
        list.push(link);list.sort(compareLink);if(list.length>(expanded?6:3))list.pop();
      }
    }
  }
  const deferred=defer?candidates.filter(c=>c.reference):[];
  if(deferred.length){
    meta.deferredReferenceCount=deferred.length;
    meta.deferredReferences=deferred.filter(c=>Buffer.byteLength(JSON.stringify(c.file.path))<=180).slice(0,3).map(c=>({path:c.file.path,role:c.role}));
  }
  if(selected.length)meta.guidance=implementationGuidance;
  if(selected.some(c=>c.consumers.size))meta.importerCountCap=3;
  const tests=new Map();
  for(const file of files.files)if(testPath(file.path)){
    const key=testAssociation(file.path,true);if(key){const list=tests.get(key)??[];if(list.length<2)list.push(file.path);tests.set(key,list);}
  }
  meta.matchedFiles=candidates.length;meta.selectedFiles=selected.length;
  meta.lexicalScanBounded=true;meta.omittedBySelection=Math.max(0,candidates.length-selected.length);
  const rows=selected.map(({file,symbol,offset,reasons,role,hint,consumers})=>{
    const anchorOffset=symbol?.source.offset??offset,excerpt=preview(file,anchorOffset);
    const observedAnchors=anchors.get(file.path)??[];
    const declarations=observedAnchors.filter(a=>a.name!==symbol?.name||a.line!==symbol?.source.line).map(({offset,...a})=>a);
    const pathCriteria=criterionHints.byName.get(file.path.split("/").at(-1).replace(/\.[^.]+$/,"").toLowerCase());
    const mainKey=symbol?symbol.name+"\0"+symbol.source.line:null;
    const mainOutsideInventory=mainKey&&anchorKeys.get(file.path)?.has(mainKey)&&!observedAnchors.some(a=>a.name===symbol.name&&a.line===symbol.source.line);
    const declarationAnchorsOmitted=Math.max(0,(anchorKeys.get(file.path)?.size??0)-observedAnchors.length-Number(Boolean(mainOutsideInventory)));
    const mainCriteria=symbol&&(symbol.kind!=="parameter"||queryTokens.has(symbol.name.toLowerCase()))?criterionHints.byName.get(symbol.name.toLowerCase()):null;
    // Prefer criterion-linked declaration windows over title/class matches.
    // These are bounded lexical observations, not enclosing-function analysis,
    // semantic branch coverage, required edits or proof of preserved behavior.
    const mainAnchor={name:symbol?.name??file.path.split("/").at(-1),kind:symbol?.kind??"lexical",line:excerpt?.line,offset:anchorOffset,...(mainCriteria?{criteria:mainCriteria}:{})};
    const guardAnchors=[...observedAnchors,mainAnchor].sort((a,b)=>Number(!a.criteria)-Number(!b.criteria)||(a.criteria?.[0]??0)-(b.criteria?.[0]??0)||a.offset-b.offset||order(a.name,b.name));
    const guards=criterionHints.count&&["implementation-candidate","imported-implementation-candidate","inspect-named-source"].includes(role)?nearbyControlFlow(file,guardAnchors,expanded):{rows:[],omitted:0,anchorsOmitted:0};
    const namedTests=testPath(file.path)?[]:tests.get(testAssociation(file.path,false))??[];
    return {content:{path:file.path,role,...(pathCriteria?{pathCriteria}:{}),...(hint?{pathHint:hint}:{}),...(consumers.size?{observedImporters:consumers.size}:{}),reasons,...(symbol?{declaration:{name:symbol.name,kind:symbol.kind,line:symbol.source.line,confidence:symbol.confidence,...(mainCriteria?{criteria:mainCriteria}:{})}}:{}),...(excerpt?{excerpt}:{}),...(declarations.length?{declarationAnchors:declarations}:{}),...(declarationAnchorsOmitted?{declarationAnchorsOmitted}:{}),...(guards.rows.length?{nearbyControlFlow:guards.rows}:{}),...(guards.omitted?{nearbyControlFlowOmitted:guards.omitted}:{}),...(guards.anchorsOmitted?{controlFlowAnchorsOmitted:guards.anchorsOmitted}:{}),...(links.get(file.path).length?{related:links.get(file.path)}:{}),...(namedTests.length?{testCandidates:namedTests.map(path=>({path,reason:"same module/package or colocated naming only"}))}:{})},source:{kind:"indexed-source-candidate",revision:files.revision,fingerprint:file.fingerprint,freshness:"observed-revision",coverage:meta.coverage,authority:false}};
  });
  if(meta.reviewCriteria){
    Object.assign(meta.reviewCriteria,criterionAnchorSummary(criterionHints.count,rows.map(row=>row.content)));
    if(rows.length&&criterionHints.preserve.length)meta.guidance+=" Review changed and preserved branches separately; inspect cancellation, error and fallback cases.";
    if(rows.some(row=>row.content.related?.some(link=>link.observedImport)))meta.guidance+=" Check each requested shared output and the intended consumer import target separately.";
  }
  return {meta,rows};
}
