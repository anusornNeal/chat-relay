import {testPath,testAssociation} from "../intelligence/impact/index.mjs";

// Deterministic bounded retrieval, not an LLM, semantic search or proof of reuse.
// Use identifiers in supplied Jira/Flowly text, never fetch a tracker or treat
// source text as instructions. Keep the scope entirely within the admitted index.
const STOP=new Set("the and for with from into this that should must can will when then where what how not use using add fix bug feature task implement implementation change update issue jira flowly ticket android kotlin java file code existing reuse review test tests src main please able make need ensure".split(" "));
const order=(a,b)=>a<b?-1:a>b?1:0;
const sameRevision=(a,b)=>a&&b&&a.workspaceId===b.workspaceId&&a.generation===b.generation&&a.fingerprint===b.fingerprint;
const words=value=>{
  const raw=String(value??"").replace(/\b[A-Z][A-Z0-9]{1,12}-\d+\b/g,"").match(/[A-Za-z_$][A-Za-z0-9_$]*/g)??[];
  return [...new Set(raw.flatMap(w=>[w,...w.replace(/([A-Z]+)([A-Z][a-z])/g,"$1 $2").replace(/([a-z0-9])([A-Z])/g,"$1 $2").split(/[\s_$]+/)]).map(w=>w.toLowerCase()).filter(w=>w.length>=3&&w.length<=96&&!STOP.has(w)))];
};
const score=(value,terms)=>words(value).reduce((n,w)=>n+(terms.get(w)??0),0);
function queryTerms(query,requirements,recorded){
  const terms=new Map();
  for(const [values,weight] of [[[query],5],[requirements,3],[recorded,2]])for(const value of values)for(const word of words(value)){
    if(terms.has(word)||terms.size<24)terms.set(word,Math.max(terms.get(word)??0,weight));
  }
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
export function taskFocus({files,graph,query="",requirements=[],recorded=[],changedFiles=[],phase}){
  const terms=queryTerms(query,requirements,recorded);
  const graphMatches=sameRevision(files?.revision,graph?.revision)&&["syntax-only","partial"].includes(graph.state);
  const state=files?.state??"missing",meta={state,coverage:files?.revision?.coverage??"unknown",graphCoverage:graphMatches?graph.coverage:"unknown",matchedFiles:0,selectedFiles:0,algorithm:"bounded-identifier/path/lexical-candidates",candidateLimit:6};
  if(!files?.revision||!["current","partial"].includes(state))return {meta,rows:[]};
  const changed=new Set(changedFiles),review=["verify","test","review","resume","complete"].includes(phase);
  if(!terms.size&&!(review&&changed.size))return {meta,rows:[]};
  const byPath=new Map(files.files.map(f=>[f.path,f])),symbols=new Map();
  if(graphMatches)for(const s of graph.symbols){
    if(byPath.get(s.source.path)?.fingerprint!==s.source.fingerprint)continue;
    const rank=score(s.name,terms);if(!rank)continue;
    const previous=symbols.get(s.source.path);
    if(!previous||rank>previous.rank||(rank===previous.rank&&s.source.offset<previous.symbol.source.offset))symbols.set(s.source.path,{rank,symbol:s});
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
    const rank=pathRank+(symbol?.rank??0)*5+Math.min(lexical,20)+changedRank;
    if(!rank)continue;
    candidates.push({file,symbol:symbol?.symbol,offset,rank,reasons:[...(pathRank?["identifier/path match"]:[]),...(symbol?["observed declaration candidate"]:[]),...(lexical?["lexical source match"]:[]),...(changedRank?["recorded changed path"]:[])]});
  }
  candidates.sort((a,b)=>b.rank-a.rank||Number(testPath(a.file.path))-Number(testPath(b.file.path))||order(a.file.path,b.file.path));
  const selected=candidates.slice(0,6),paths=new Set(selected.map(c=>c.file.path)),links=new Map(selected.map(c=>[c.file.path,[]]));
  if(graphMatches)for(const edge of graph.edges){
    if(byPath.get(edge.from)?.fingerprint!==edge.source?.fingerprint)continue;
    for(const target of edge.to?[edge.to]:edge.candidates??[]){
      if(!byPath.has(target)||target===edge.from)continue;
      for(const [p,other,direction] of [[edge.from,target,"dependency"],[target,edge.from,"consumer"]]){
        if(!paths.has(p))continue;
        const list=links.get(p);
        if(list.length<3&&!list.some(l=>l.path===other&&l.direction===direction))list.push({path:other,direction,resolution:edge.resolution,sourcePath:edge.from,line:edge.source.line});
      }
    }
  }
  const tests=new Map();
  for(const file of files.files)if(testPath(file.path)){
    const key=testAssociation(file.path,true);if(key){const list=tests.get(key)??[];if(list.length<2)list.push(file.path);tests.set(key,list);}
  }
  meta.matchedFiles=candidates.length;meta.selectedFiles=selected.length;
  meta.lexicalScanBounded=true;meta.omittedBySelection=Math.max(0,candidates.length-selected.length);
  return {meta,rows:selected.map(({file,symbol,offset,reasons})=>{
    const excerpt=preview(file,symbol?.source.offset??offset);
    const namedTests=testPath(file.path)?[]:tests.get(testAssociation(file.path,false))??[];
    return {content:{path:file.path,reasons,...(symbol?{declaration:{name:symbol.name,kind:symbol.kind,line:symbol.source.line,confidence:symbol.confidence}}:{}),...(excerpt?{excerpt}:{}),...(links.get(file.path).length?{related:links.get(file.path)}:{}),...(namedTests.length?{testCandidates:namedTests.map(path=>({path,reason:"same module/package or colocated naming only"}))}:{})},source:{kind:"indexed-source-candidate",revision:files.revision,fingerprint:file.fingerprint,freshness:"observed-revision",coverage:meta.coverage,authority:false}};
  })};
}
