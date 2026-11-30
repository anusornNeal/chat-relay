import {Worker} from "node:worker_threads";
import {createHash} from "node:crypto";
import path from "node:path";
import {validateRevision} from "../../../../full-contracts/index.mjs";
const id=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const same=(a,b)=>["accountId","agentId","projectId","workspaceId"].every(k=>a?.[k]===b[k]);
const equal=(a,b)=>a?.workspaceId===b?.workspaceId&&a?.generation===b?.generation&&a?.fingerprint===b?.fingerprint;
const bound=(v,d,m)=>Number.isSafeInteger(v)&&v>0&&v<=m?v:d;
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const known=p=>/\.(?:[cm]?[jt]s|jsx|tsx|kts?)$/i.test(p);
const evidence=(file,ref)=>({path:file.path,fingerprint:file.fingerprint,line:ref.line,column:ref.column,offset:ref.offset});
const order=(a,b)=>a<b?-1:a>b?1:0;
function createParser({timeoutMs=5000,signal}={}){
  const worker=new Worker(new URL("./worker.mjs",import.meta.url),{resourceLimits:{maxOldGenerationSizeMb:128,stackSizeMb:4}});
  let seq=0,pending=null,closed=false,termination=null;
  function finish(error,result){if(!pending)return;const p=pending;pending=null;clearTimeout(p.timer);error?p.reject(error):p.resolve(result);}
  const abort=()=>{finish(Error("full_graph_cancelled"));void close().catch(()=>{});};
  function close(){
    if(termination)return termination;
    signal?.removeEventListener("abort",abort);
    if(closed)return termination=Promise.resolve();
    closed=true;finish(Error("full_graph_parser_closed"));
    // Abort/timeout and the build finalizer must await the same observed stop.
    // Defer the native call so even a synchronous failure remains shared.
    return termination=Promise.resolve().then(()=>worker.terminate());
  }
  worker.on("error",()=>finish(Error("full_graph_parser_failed")));
  worker.on("exit",()=>{closed=true;signal?.removeEventListener("abort",abort);finish(Error("full_graph_parser_exited"));});
  worker.on("message",message=>{if(pending?.id===message.requestId)finish(message.error?Error(message.error):null,message.results);});
  signal?.addEventListener("abort",abort,{once:true});
  return {parse(files){if(closed||signal?.aborted)return Promise.reject(Error("full_graph_cancelled"));assert(!pending,"full_graph_parser_busy");return new Promise((resolve,reject)=>{const requestId=++seq;pending={id:requestId,resolve,reject,timer:setTimeout(()=>{finish(Error("full_graph_parser_timeout"));void close().catch(()=>{});},timeoutMs)};try{worker.postMessage({requestId,files});}catch{finish(Error("full_graph_parser_failed"));}});},close};
}
function resolveRelative(source,spec,files){
  if(typeof spec!=="string"||!spec.startsWith("."))return [];
  const base=path.posix.normalize(path.posix.join(path.posix.dirname(source),spec));
  if(base.startsWith("../")||base===".."||path.posix.isAbsolute(base))return [];
  const ext=[".ts",".tsx",".mts",".cts",".js",".jsx",".mjs",".cjs"];
  const candidates=[base,...ext.map(e=>base+e),...ext.map(e=>base+"/index"+e)];
  return [...new Set(candidates.filter(p=>files.has(p)))].sort(order);
}
function assemble(view,parsed,limits){
  const files=new Map(view.files.map(f=>[f.path,f])),symbols=[],edges=[],unsupported=[],limitations=new Set(["Module-file edges and lexical candidates only; DI, reflection, dynamic dispatch, generated dependencies and semantic references remain unknown."]);
  let partial=view.revision.coverage!=="complete",truncated=false;
  const qualified=new Map();
  for(const file of view.files){
    const p=parsed.get(file.path)?.data;
    if(!p){unsupported.push(file.path);partial=true;continue;}
    for(const item of p.limitations??[])limitations.add(item);
    partial||=p.partial;
    for(const s of p.symbols){
      if(symbols.length>=limits.symbols){truncated=true;break;}
      const node=Object.freeze({id:"symbol:"+digest([view.scope.accountId,view.scope.agentId,view.scope.projectId,view.scope.workspaceId,file.path,s.offset,s.kind,s.name]),name:s.name,kind:s.kind,scope:Object.freeze([...s.scope]),confidence:s.confidence,source:Object.freeze({...evidence(file,s),end:s.end})});
      symbols.push(node);
      if(s.qualified){const values=qualified.get(s.qualified)??[];values.push(file.path);qualified.set(s.qualified,values);}
    }
  }
  for(const file of view.files){
    const p=parsed.get(file.path)?.data;if(!p)continue;
    for(const ref of p.imports){
      if(edges.length>=limits.edges){truncated=true;break;}
      let candidates=[],resolution="unresolved";
      if(ref.kind==="kotlin-import"){candidates=[...new Set(qualified.get(ref.specifier)??[])].sort(order);resolution=candidates.length?"candidate":"unresolved";}
      else if(ref.kind!=="dynamic"){candidates=resolveRelative(file.path,ref.specifier,files);resolution=candidates.length===1?"relative-path":candidates.length>1?"ambiguous":"unresolved";}
      if(candidates.length>limits.candidates){candidates=candidates.slice(0,limits.candidates);truncated=true;}
      if(resolution!=="relative-path")partial=true;
      edges.push(Object.freeze({from:file.path,to:resolution==="relative-path"?candidates[0]:null,candidates:Object.freeze(candidates),kind:ref.kind,specifier:ref.specifier,resolution,source:Object.freeze(evidence(file,ref))}));
    }
  }
  const outgoing=new Map(),incoming=new Map();
  for(const e of edges){const out=outgoing.get(e.from)??[];out.push(e);outgoing.set(e.from,out);for(const candidate of e.to?[e.to]:e.candidates){const rows=incoming.get(candidate)??[];rows.push(e);incoming.set(candidate,rows);}}
  return {revision:Object.freeze(validateRevision(view.revision)),symbols:Object.freeze(symbols),edges:Object.freeze(edges),files:new Set(files.keys()),outgoing,incoming,coverage:partial||truncated?"partial":"syntax-only",truncated,unsupported:Object.freeze(unsupported),limitations:Object.freeze([...limitations]),stats:Object.freeze({parsedFiles:parsed.size,symbols:symbols.length,edges:edges.length,unsupported:unsupported.length})};
}
export function createSymbolGraph({scope,fileIndex,checkPressure=()=>false,limits={},parserFactory=createParser}={}){
  assert(scope&&["accountId","agentId","projectId","workspaceId"].every(k=>id(scope[k])),"full_invalid_graph_scope");
  scope=Object.freeze(Object.fromEntries(["accountId","agentId","projectId","workspaceId"].map(k=>[k,scope[k]])));
  assert(fileIndex&&typeof fileIndex.capture==="function","full_graph_file_index_required");
  const limitsUsed={files:bound(limits.files,4000,12000),symbols:bound(limits.symbols,60000,120000),edges:bound(limits.edges,30000,60000),candidates:32,chunk:bound(limits.chunk,16,64),timeoutMs:bound(limits.timeoutMs,5000,15000)};
  let current=null,cache=new Map(),inFlight=null,disposed=false;
  const check=principal=>{assert(!disposed,"full_graph_disposed");assert(same(scope,principal),"full_unauthorized");};
  const fileView=principal=>{const view=fileIndex.capture({principal});assert(same(scope,view.scope),"full_unauthorized");return view;};
  const status=view=>!current?"missing":!equal(current.revision,view.revision)||!["current","partial"].includes(view.state)?"stale":current.coverage==="partial"?"partial":"syntax-only";
  async function build({principal,signal,force}){
    const view=fileView(principal);
    if(!view.revision||!["current","partial"].includes(view.state))throw Error("full_graph_index_not_current");
    validateRevision(view.revision);
    assert(view.revision.workspaceId===scope.workspaceId,"full_graph_revision_scope_mismatch");
    if(!force&&current&&equal(current.revision,view.revision))return {published:false,state:status(view),revision:current.revision,stats:{...current.stats}};
    let next=new Map(),pending=[],reused=0,cachedRows=0;
    const maxCachedRows=limitsUsed.symbols+limitsUsed.edges;
    const keep=(file,data)=>{const rows=data.symbols.length+data.imports.length;if(cachedRows+rows>maxCachedRows)return false;cachedRows+=rows;next.set(file.path,{fingerprint:file.fingerprint,data});return true;};
    const candidates=view.files.filter(f=>known(f.path)).slice(0,limitsUsed.files);
    for(const f of candidates){
      const cached=cache.get(f.path);
      if(cached?.fingerprint===f.fingerprint){if(keep(f,cached.data))reused++;}
      else pending.push(f);
    }
    let parser;
    try{
      if(pending.length)parser=parserFactory({timeoutMs:limitsUsed.timeoutMs,signal});
      for(let offset=0;offset<pending.length;offset+=limitsUsed.chunk){
        if(disposed||signal?.aborted)throw Error("full_graph_cancelled");
        if(await checkPressure()===true)throw Error("full_graph_resource_pressure");
        const chunk=pending.slice(offset,offset+limitsUsed.chunk),parsed=await parser.parse(chunk.map(f=>({path:f.path,text:f.text})));
        assert(Array.isArray(parsed)&&parsed.length===chunk.length,"full_graph_parser_failed");
        for(let i=0;i<chunk.length;i++){assert(parsed[i].path===chunk[i].path,"full_graph_parser_failed");keep(chunk[i],parsed[i].parsed);}
      }
      const latest=fileView(principal);
      if(disposed||signal?.aborted||!equal(view.revision,latest.revision)||!["current","partial"].includes(latest.state))throw Error("full_graph_inputs_changed");
      const generation=assemble(view,next,limitsUsed);
      current=generation;cache=next;
      return {published:true,state:status(latest),revision:current.revision,stats:{...current.stats,reused,parsed:next.size-reused,omitted:candidates.length-next.size}};
    }finally{await parser?.close();}
  }
  function refresh(args){check(args.principal);if(inFlight)return inFlight;inFlight=(async()=>{try{return await build(args);}catch(error){return {published:false,state:current?"stale":"missing",revision:current?.revision??null,error:error.message?.startsWith("full_")?error.message:"full_graph_failed"};}finally{inFlight=null;}})();return inFlight;}
  function capture({principal}){check(principal);const view=fileView(principal);return {scope,state:status(view),revision:current?.revision??null,coverage:current?.coverage??"unknown",symbols:current?.symbols??[],edges:current?.edges??[],unsupported:current?.unsupported??[],limitations:current?.limitations??[],truncated:current?.truncated??false,stats:current?.stats??null};}
  function lookup({principal,query,limit=30,cursor}){
    const view=capture({principal});assert(typeof query==="string"&&query.length>0&&query.length<=128,"full_invalid_symbol_query");limit=bound(limit,30,100);
    const key=digest([view.revision,query.toLowerCase()]);let offset=0;if(cursor){assert(cursor.key===key&&Number.isSafeInteger(cursor.offset)&&cursor.offset>=0,"full_graph_cursor_stale");offset=cursor.offset;}
    const matches=view.symbols.filter(s=>s.name.toLowerCase().includes(query.toLowerCase())).sort((a,b)=>order(a.name,b.name)||order(a.source.path,b.source.path)||a.source.offset-b.source.offset);
    return {state:view.state,revision:view.revision,coverage:view.coverage,results:matches.slice(offset,offset+limit),nextCursor:offset+limit<matches.length?{key,offset:offset+limit}:null,limitations:view.limitations};
  }
  function traverse({principal,files,direction="consumers",depth=3,maxNodes=128,maxEdges=256}){
    check(principal);const view=capture({principal});assert(Array.isArray(files)&&files.length>0&&files.length<=64&&files.every(p=>typeof p==="string"&&p.length<=1024),"full_invalid_graph_roots");
    assert(["consumers","dependencies"].includes(direction),"full_invalid_graph_direction");
    depth=bound(depth,3,10);maxNodes=bound(maxNodes,128,512);maxEdges=bound(maxEdges,256,1024);
    const seen=new Set(),queue=files.map(file=>({file,level:0})),result=[],edges=[],unknownRoots=[];let truncated=false;
    const map=direction==="consumers"?current?.incoming:current?.outgoing;
    while(queue.length){
      const entry=queue.shift();if(seen.has(entry.file))continue;
      if(seen.size>=maxNodes){truncated=true;break;}seen.add(entry.file);
      if(!current?.files.has(entry.file))unknownRoots.push(entry.file);
      result.push(entry);
      const adjacent=map?.get(entry.file)??[];
      if(entry.level>=depth){if(adjacent.length)truncated=true;continue;}
      for(const edge of adjacent){
        if(edges.length>=maxEdges){truncated=true;break;}
        edges.push(edge);
        for(const next of direction==="consumers"?[edge.from]:edge.to?[edge.to]:edge.candidates){if(!seen.has(next))queue.push({file:next,level:entry.level+1});}
      }
      if(edges.length>=maxEdges&&queue.length){truncated=true;break;}
    }
    return {state:view.state,revision:view.revision,coverage:truncated||unknownRoots.length?"partial":view.coverage,nodes:result,edges,truncated,unknownRoots,limitations:view.limitations,continuation:truncated?"Refine root set or raise explicit traversal budget.":null};
  }
  function dispose({principal}){check(principal);disposed=true;current=null;cache.clear();}
  return Object.freeze({refresh,capture,lookup,traverse,dispose});
}
