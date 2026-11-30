import {createHash,createHmac,randomBytes,timingSafeEqual} from "node:crypto";
import {FullContractError,validateResourceClaim,validateRevision} from "../../../full-contracts/index.mjs";
import {normalizeHistory} from "../session/metadata.mjs";
import {projectJob,projectWorkspace} from "./session-projection.mjs";

export const SESSION_EXPORT_MAX_BYTES=48*1024;
const SECTIONS=Object.freeze(["session","workspace","workspaceRevision","jobs","claims","history"]);
const MAX_ITEMS=64;
const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const json=JSON.stringify;
const bytes=value=>Buffer.byteLength(json(value),"utf8");
const hash=value=>createHash("sha256").update(json(value)).digest("hex");
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==="object"?
  Object.fromEntries(Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>[key,canonical(value[key])])):value;
const omissions=Object.freeze([
  "Full transcripts and raw command output are not retained/exported.",
  "Workspace/Git files, source indexes and in-memory context deliveries are not exported.",
  "Private workspace paths, recovery credentials and verification launch inputs are omitted.",
  "Internal request deduplication, chat bindings and consumer cursors are omitted.",
  "SQLite files, WAL/free pages and backups are not exported; this is not a database backup.",
  "Only retained history is exported; pruned history cannot be reconstructed."
]);
function publicDataset(raw){
  return canonical({
    schemaVersion:raw.schemaVersion,ownerEpoch:raw.ownerEpoch,session:raw.session,
    workspace:projectWorkspace(raw.workspace),
    workspaceRevision:raw.workspaceRevision?validateRevision(raw.workspaceRevision):null,
    jobs:raw.jobs.map(projectJob),claims:raw.claims.map(validateResourceClaim),
    history:raw.history.map(value=>({...normalizeHistory(value,raw.session.taskSessionId),storeSequence:value.storeSequence})),
    historyFloor:raw.historyFloor,historySequence:raw.historySequence
  });
}

// This private host adapter never writes an export file or contacts a service.
// The store supplies one coherent, bounded set of all retained rows. A stateless
// signed cursor cannot authorize access: every page rechecks owned read scope,
// confirmation and current content, including jobs/history outside revision CAS.
export function createSessionExporter({store}){
  const secret=randomBytes(32);
  const signature=fields=>createHmac("sha256",secret).update(json(fields)).digest("base64url");
  function encode(fields){return Buffer.from(json([...fields,signature(fields)])).toString("base64url");}
  function decode(cursor,scope,epoch,content){
    require(typeof cursor==="string"&&cursor.length>0&&cursor.length<=512&&/^[A-Za-z0-9_-]+$/.test(cursor),"full_invalid_cursor");
    let tuple;
    try{tuple=JSON.parse(Buffer.from(cursor,"base64url").toString("utf8"));}catch{throw new FullContractError("full_invalid_cursor");}
    require(Array.isArray(tuple)&&tuple.length===7&&tuple[0]===1&&
      tuple.slice(1,4).every(value=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value))&&
      Number.isSafeInteger(tuple[4])&&tuple[4]>=0&&tuple[4]<SECTIONS.length&&
      Number.isSafeInteger(tuple[5])&&tuple[5]>=0&&tuple[5]<=256&&
      typeof tuple[6]==="string"&&/^[A-Za-z0-9_-]{43}$/.test(tuple[6])&&
      Buffer.from(json(tuple)).toString("base64url")===cursor,"full_invalid_cursor");
    require(tuple[1]===scope,"full_invalid_cursor");
    // An old host has a different signing key and epoch. Report restart as stale,
    // without treating its signature or any caller field as renewed authority.
    require(tuple[2]===epoch,"full_export_stale_cursor");
    const expected=Buffer.from(signature(tuple.slice(0,6))),actual=Buffer.from(tuple[6]);
    require(expected.length===actual.length&&timingSafeEqual(expected,actual),"full_invalid_cursor");
    require(tuple[3]===content,"full_export_stale_cursor");
    return {section:tuple[4],offset:tuple[5]};
  }
  function page({principal,taskSessionId,confirmed,cursor}){
    const raw=store.readSessionExport({principal,taskSessionId,confirmed});
    const data=publicDataset(raw),content=hash(data),epoch=hash(data.ownerEpoch);
    const scope=hash([principal.accountId,principal.agentId,taskSessionId]);
    const sections=[[data.session],data.workspace?[data.workspace]:[],data.workspaceRevision?[data.workspaceRevision]:[],data.jobs,data.claims,data.history];
    let position=cursor===undefined?{section:0,offset:0}:decode(cursor,scope,epoch,content);
    require(position.offset<sections[position.section].length,"full_invalid_cursor");
    const section=position.section,start=position.offset,all=sections[section];
    const nextPosition=offset=>{
      if(offset<all.length)return {section,offset};
      for(let index=section+1;index<sections.length;index++)if(sections[index].length)return {section:index,offset:0};
      return null;
    };
    const make=items=>{
      const next=nextPosition(start+items.length);
      return {format:"chat-relay.session-export",version:1,taskSessionId,ownerEpoch:data.ownerEpoch,
        revision:data.session.revision,exportId:"sha256:"+content,section:SECTIONS[section],offset:start,items,
        nextCursor:next?encode([1,scope,epoch,content,next.section,next.offset]):null,complete:next===null,
        retention:{scope:"all-retained-public-session-records",schemaVersion:data.schemaVersion,
          counts:Object.fromEntries(SECTIONS.map((name,index)=>[name,sections[index].length])),
          history:{floor:data.historyFloor,sequence:data.historySequence,retained:data.history.length,pruned:data.historyFloor>0}},
        omissions,budget:{unit:"utf8-json-bytes",limit:SESSION_EXPORT_MAX_BYTES}};
    };
    const items=[];
    for(let index=start;index<all.length&&items.length<MAX_ITEMS;index++){
      items.push(all[index]);
      if(bytes(make(items))>SESSION_EXPORT_MAX_BYTES){items.pop();break;}
    }
    require(items.length>0,"full_export_record_too_large");
    const result=make(items);
    require(bytes(result)<=SESSION_EXPORT_MAX_BYTES,"full_response_too_large");
    return result;
  }
  return Object.freeze({page});
}
