import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { applyJobEvent, newJob, jobIsSettled, validateWorkspaceBinding, validateRevision, validateResourceClaim, validateConsumerCursor } from "../../../full-contracts/index.mjs";
import { NATIVE_RECOVERY_PROTOCOLS, validNativeRecovery } from "../../../full-contracts/native-job.mjs";
import { STORE_APPLICATION_ID, STORE_SCHEMA_VERSION, MIGRATIONS } from "./schema.mjs";
import { StoreError, requireStore, id, identifier, boundedText, principal as scopePrincipal, status as validStatus, closed, EMPTY_FACTS, normalizeFacts, normalizeHistory } from "./metadata.mjs";

export { STORE_SCHEMA_VERSION, StoreError };
const now=()=>new Date().toISOString();
const json=JSON.stringify;
const parse=JSON.parse;
const fingerprint=value=>createHash("sha256").update(json(value)).digest("hex");
const allowedIntent=["ensure","create","resume","new-attempt"];
const LIMITS=Object.freeze({sessions:1000,requests:512,jobs:128,claims:128,consumers:64,history:256,historyBatch:64,snapshotBytes:56*1024});
const asContract=(fn,value)=>{try{return fn(value);}catch(error){throw new StoreError(error.code||"full_invalid_metadata");}};
function transaction(db,fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const result=fn(); db.exec("COMMIT"); return result; }
  catch(error) { try{db.exec("ROLLBACK");}catch{} throw error; }
}
function reconcileUncertain(db) {
  for(const row of db.prepare("SELECT job_id,value FROM jobs").all()) {
    const job=parse(row.value);
    if(!["exited","cancelled","outcome-unknown"].includes(job.state))
      db.prepare("UPDATE jobs SET value=? WHERE job_id=?").run(json({...job,state:"outcome-unknown"}),row.job_id);
  }
  for(const row of db.prepare("SELECT resource_id,session_id,value FROM claims").all()) {
    const claim=parse(row.value);
    if(claim.state==="reserved")
      db.prepare("UPDATE claims SET value=? WHERE resource_id=? AND session_id=?").run(json({...claim,state:"quarantined"}),row.resource_id,row.session_id);
  }
}
function schemaVersion(db){return db.prepare("PRAGMA user_version").get().user_version;}
function publicSession(row) {
  return {taskSessionId:row.id,accountId:row.account_id,agentId:row.agent_id,title:row.title,
    projectKey:row.project_key,status:row.status,previousSessionId:row.previous_id,
    revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at,facts:parse(row.facts)};
}
function bindingValue(value) {
  if(value===undefined)return null;
  // A binding must originate from a verified identity adapter, not a chat title,
  // project, request metadata or arbitrary caller-supplied transport session id.
  requireStore(value&&value.verified===true&&["chat","explicit"].includes(value.kind),"full_unverified_binding");
  return {kind:value.kind,id:id(value.id)};
}
function storageError(error) {
  if(error instanceof StoreError)return error;
  // node:sqlite exposes SQLite-specific errcode in some supported Node versions.
  const primary=Number.isInteger(error.errcode)?error.errcode&255:0;
  const code=primary===13?"full_storage_full":primary===5||primary===6?"full_storage_busy":primary===11||primary===26?"full_storage_corrupt":"full_storage_failed";
  return new StoreError(code,"Local state operation failed; no successful commit ACK was issued.");
}


// The dedicated guard contains ownership epochs only, never session data.
// SQLite EXCLUSIVE locking mode retains its OS file lock across commits until
// this connection closes. A crashed process releases that lock. A predecessor
// epoch is recoverable only if it was committed through this guard protocol.
// The active/pending pair covers crashes on either side of the primary commit.
function openOwnerGuard(directory,ownerEpoch) {
  const file=path.join(directory,"owner-guard.sqlite"),applicationId=0x524c5947;
  for(const candidate of [file,file+"-journal"]){
    try{const stat=fs.lstatSync(candidate);requireStore(stat.isFile()&&!stat.isSymbolicLink(),"full_invalid_store_file");}
    catch(error){if(error.code!=="ENOENT")throw storageError(error);}
  }
  let lock;
  try{
    lock=new DatabaseSync(file);
    lock.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;");
    const app=lock.prepare("PRAGMA application_id").get().application_id;
    const version=lock.prepare("PRAGMA user_version").get().user_version;
    const count=lock.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
    requireStore((app===0&&version===0&&count===0)||(app===applicationId&&version===1&&count===1),"full_storage_unrecognized");
    if(app===0){
      lock.exec("CREATE TABLE owner_guard(id INTEGER PRIMARY KEY CHECK(id=1), active_epoch TEXT, pending_epoch TEXT); INSERT INTO owner_guard VALUES(1,NULL,NULL); PRAGMA application_id="+applicationId+"; PRAGMA user_version=1;");
    }
    const previous=lock.prepare("SELECT active_epoch,pending_epoch FROM owner_guard WHERE id=1").get();
    requireStore(previous,"full_storage_corrupt");
    lock.exec("COMMIT");
    if(process.platform!=="win32")fs.chmodSync(file,0o600);
    return {
      permits(epoch){return epoch!==ownerEpoch&&[previous.active_epoch,previous.pending_epoch].includes(epoch);},
      prepare(epoch){transaction(lock,()=>lock.prepare("UPDATE owner_guard SET active_epoch=?,pending_epoch=? WHERE id=1").run(epoch,ownerEpoch));},
      finish(){transaction(lock,()=>lock.prepare("UPDATE owner_guard SET active_epoch=?,pending_epoch=NULL WHERE id=1").run(ownerEpoch));},
      close(){lock.close();}
    };
  }catch(error){
    try{lock?.close();}catch{}
    const primary=Number.isInteger(error.errcode)?error.errcode&255:0;
    if(primary===5||primary===6)throw new StoreError("full_store_owned","A Full runtime still holds the store's operating-system owner lock.");
    throw storageError(error);
  }
}

/**
 * One first-party Full host owns this database. ownerEpoch must be unique per
 * instance. A trusted supervisor may recover a known, confirmed-stopped previous
 * owner by supplying its exact epoch. No PID/lease timeout authorizes recovery.
 * DB fencing protects DB writes, not old arbitrary OS child processes.
 */
export function openSessionStore({directory,ownerEpoch,recoverPrevious,historyLimit=LIMITS.history,maxDatabasePages}={}) {
  id(ownerEpoch);
  requireStore(typeof directory==="string"&&path.isAbsolute(directory),"full_invalid_store_directory");
  requireStore(Number.isInteger(historyLimit)&&historyLimit>=1&&historyLimit<=LIMITS.history,"full_invalid_history_limit");
  if(maxDatabasePages!==undefined)requireStore(Number.isSafeInteger(maxDatabasePages)&&maxDatabasePages>=1&&maxDatabasePages<=1_000_000,"full_invalid_storage_limit");
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  requireStore(fs.lstatSync(directory).isDirectory()&&!fs.lstatSync(directory).isSymbolicLink(),"full_invalid_store_directory");
  const file=path.join(fs.realpathSync(directory),"sessions.sqlite");
  for(const candidate of [file,file+"-wal",file+"-shm"]){
    try{const stat=fs.lstatSync(candidate);requireStore(stat.isFile()&&!stat.isSymbolicLink(),"full_invalid_store_file");}
    catch(error){if(error.code!=="ENOENT")throw storageError(error);}
  }
  let db, ownerGuard, disposed=false;
  try {
    ownerGuard=openOwnerGuard(path.dirname(file),ownerEpoch);
    db=new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=500; PRAGMA foreign_keys=ON;");
    const applicationId=db.prepare("PRAGMA application_id").get().application_id;
    const version=schemaVersion(db);
    const count=db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
    requireStore((applicationId===0&&version===0&&count===0)||applicationId===STORE_APPLICATION_ID,"full_storage_unrecognized","Unrecognized local database; preserve it for recovery.");
    requireStore(version<=STORE_SCHEMA_VERSION,"full_schema_incompatible","Database is newer than this runtime. Do not downgrade or reset.");
    requireStore((applicationId===0&&version===0)||(applicationId===STORE_APPLICATION_ID&&version>=1),"full_storage_unrecognized");
    requireStore(db.prepare("PRAGMA quick_check(1)").get().quick_check==="ok","full_storage_corrupt");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    if(process.platform!=="win32")fs.chmodSync(file,0o600);
    if(maxDatabasePages!==undefined)db.exec("PRAGMA max_page_count="+maxDatabasePages);
    transaction(db,()=>{
      let current=schemaVersion(db);
      // Recheck within the writer transaction before touching shared state.
      requireStore(current<=STORE_SCHEMA_VERSION,"full_schema_incompatible");
      requireStore(current===0||db.prepare("PRAGMA application_id").get().application_id===STORE_APPLICATION_ID,"full_storage_unrecognized");
      if(current===0) {
        requireStore(db.prepare("PRAGMA application_id").get().application_id===0&&
          db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n===0,"full_storage_unrecognized");
        db.exec(MIGRATIONS[0]);
        db.exec("PRAGMA application_id="+STORE_APPLICATION_ID+"; PRAGMA user_version=1;");
        current=1;
      }
      const existing=db.prepare("SELECT epoch FROM store_owner WHERE id=1").get().epoch;
      requireStore(existing===null||ownerGuard.permits(existing)||(recoverPrevious?.confirmedStopped===true&&
        recoverPrevious.ownerEpoch===existing&&existing!==ownerEpoch),"full_store_owned",
        "A Full runtime owns this store. Recover only after confirmed owner shutdown.");
      while(current<STORE_SCHEMA_VERSION) {
        db.exec(MIGRATIONS[current]);current++;
        db.exec("PRAGMA user_version="+current);
      }
      ownerGuard.prepare(existing);
      db.prepare("UPDATE store_owner SET epoch=? WHERE id=1").run(ownerEpoch);
      reconcileUncertain(db);
      // Old optional history may have been buffered outside SQLite at exit.
      // Epoch mismatch forces a full snapshot; every restart has an explicit gap.
    });
    ownerGuard.finish();
  }catch(error){try{db?.close();}catch{}try{ownerGuard?.close();}catch{}throw storageError(error);}
  // Compile the fixed internal SQL once per store, after migrations finish.
  // Only statements are reused: every execution binds fresh parameters and
  // reads current rows, including ownership/epoch checks. All calls are sync.
  const statements=new Map();
  function prepare(sql){
    let statement=statements.get(sql);
    if(!statement){statement=db.prepare(sql);statements.set(sql,statement);}
    return statement;
  }
  function guard(){
    requireStore(!disposed,"full_store_closed");
    requireStore(prepare("SELECT epoch FROM store_owner WHERE id=1").get().epoch===ownerEpoch,"full_store_fenced");
  }
  function write(fn){
    try{return transaction(db,()=>{guard();return fn();});}
    catch(error){throw storageError(error);}
  }
  function read(fn){try{guard();return fn();}catch(error){throw storageError(error);}}
  function owned(p,taskSessionId,scope="read") {
    const {accountId,agentId}=scopePrincipal(p,scope);
    const row=prepare("SELECT * FROM sessions WHERE id=? AND account_id=? AND agent_id=?").get(id(taskSessionId),accountId,agentId);
    requireStore(row,"full_unauthorized");
    return row;
  }
  function ensure({principal,taskSessionId,verifiedBinding,idempotencyKey,intent="ensure",title="",projectKey=null}={}) {
    const p=scopePrincipal(principal,"write");
    const requestKey=id(idempotencyKey);
    requireStore(allowedIntent.includes(intent),"full_invalid_intent");
    const binding=bindingValue(verifiedBinding);
    const titleSafe=boundedText(title,256);
    const projectSafe=projectKey===null?null:boundedText(projectKey,256);
    const explicit=taskSessionId===undefined?null:id(taskSessionId);
    const fp=fingerprint({explicit,binding,intent,title:titleSafe,projectKey:projectSafe});
    return write(()=>{
      const previous=prepare("SELECT fingerprint,session_id FROM requests WHERE account_id=? AND agent_id=? AND request_key=?").get(p.accountId,p.agentId,requestKey);
      if(previous) {
        requireStore(previous.fingerprint===fp,"full_idempotency_conflict");
        return {acknowledged:true,disposition:"retry",session:publicSession(owned(principal,previous.session_id,"write"))};
      }
      const bound=binding?prepare("SELECT session_id FROM bindings WHERE account_id=? AND agent_id=? AND binding_kind=? AND binding_id=?").get(p.accountId,p.agentId,binding.kind,binding.id):null;
      requireStore(!explicit||!bound||explicit===bound.session_id,"full_binding_conflict");
      let row=explicit?owned(principal,explicit,"write"):bound?owned(principal,bound.session_id,"write"):null;
      let disposition="resume", predecessor=null;
      if(intent==="new-attempt"){
        requireStore(explicit&&row&&closed(row.status),"full_explicit_terminal_session_required");
        predecessor=row.id;row=null;disposition="new-attempt";
      } else if(intent==="create"){
        requireStore(!row&&!explicit&&!bound,"full_session_exists");
      } else if(intent==="resume"){
        requireStore(row,"full_session_not_found","Explicit session or verified binding is required to resume.");
      } else if(row&&closed(row.status)){
        throw new StoreError("full_explicit_resume_or_new_attempt","Session is terminal; select explicit resume or new attempt.");
      }
      if(!row) {
        if(intent==="ensure"&&!binding&&titleSafe) {
          const hints=prepare("SELECT id,title,project_key,status FROM sessions WHERE account_id=? AND agent_id=? AND title=? AND (? IS NULL OR project_key=?) ORDER BY id LIMIT 21").all(p.accountId,p.agentId,titleSafe,projectSafe,projectSafe);
          if(hints.length)return {acknowledged:false,disposition:"choose-session",candidates:hints.slice(0,20).map(x=>({taskSessionId:x.id,title:x.title,projectKey:x.project_key,status:x.status})),truncated:hints.length>20};
        }
        requireStore(prepare("SELECT count(*) n FROM sessions WHERE account_id=? AND agent_id=?").get(p.accountId,p.agentId).n<LIMITS.sessions,"full_session_limit");
        const created=now(),sessionId=randomUUID();
        prepare("INSERT INTO sessions(id,account_id,agent_id,title,project_key,status,previous_id,revision,facts,created_at,updated_at) VALUES(?,?,?,?,?,'active',?,1,?,?,?)").run(sessionId,p.accountId,p.agentId,titleSafe||"Untitled task",projectSafe,predecessor,json(EMPTY_FACTS),created,created);
        row=owned(principal,sessionId,"write");
        if(disposition!=="new-attempt")disposition="created";
      }
      if(binding&&(!bound||predecessor)){
        prepare("INSERT INTO bindings(account_id,agent_id,binding_kind,binding_id,session_id) VALUES(?,?,?,?,?) ON CONFLICT(account_id,agent_id,binding_kind,binding_id) DO UPDATE SET session_id=excluded.session_id").run(p.accountId,p.agentId,binding.kind,binding.id,row.id);
      }
      requireStore(prepare("SELECT count(*) n FROM requests WHERE session_id=?").get(row.id).n<LIMITS.requests,"full_idempotency_limit");
      prepare("INSERT INTO requests(account_id,agent_id,request_key,fingerprint,session_id) VALUES(?,?,?,?,?)").run(p.accountId,p.agentId,requestKey,fp,row.id);
      return {acknowledged:true,disposition,session:publicSession(row)};
    });
  }
  function checkpoint({principal,taskSessionId,expectedRevision,facts,status}){
    const normalized=normalizeFacts(facts,taskSessionId);
    return write(()=>{
      const row=owned(principal,taskSessionId,"write");
      requireStore(!closed(row.status),"full_session_terminal");
      requireStore(Number.isSafeInteger(expectedRevision)&&row.revision===expectedRevision,"full_revision_conflict");
      const nextStatus=status===undefined?row.status:validStatus(status);
      if(closed(nextStatus)) {
        for(const job of prepare("SELECT value FROM jobs WHERE session_id=?").all(row.id))
          requireStore(jobIsSettled(parse(job.value)),"full_jobs_unresolved");
        for(const claim of prepare("SELECT value FROM claims WHERE session_id=?").all(row.id))
          requireStore(parse(claim.value).state==="released","full_resources_unresolved");
      }
      prepare("UPDATE sessions SET facts=?,status=?,revision=revision+1,updated_at=? WHERE id=?").run(json(normalized),nextStatus,now(),row.id);
      return {acknowledged:true,revision:expectedRevision+1,session:publicSession(owned(principal,row.id,"write"))};
    });
  }
  function setWorkspace({principal,taskSessionId,binding,expectedRevision}){
    const value=asContract(validateWorkspaceBinding,binding);
    requireStore(value.taskSessionId===taskSessionId,"full_unauthorized");
    if(binding.branch!==undefined)value.branch=boundedText(binding.branch,256);
    if(binding.rootRef!==undefined)value.rootRef=boundedText(binding.rootRef,512);
    if(binding.primaryRootRef!==undefined)value.primaryRootRef=boundedText(binding.primaryRootRef,512);
    if(binding.baseCommit!==undefined){
      requireStore(typeof binding.baseCommit==="string"&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(binding.baseCommit),"full_invalid_workspace_base");
      value.baseCommit=binding.baseCommit;
    }
    if(binding.baselineStatusFingerprint!==undefined){
      requireStore(typeof binding.baselineStatusFingerprint==="string"&&/^sha256:[a-f0-9]{64}$/.test(binding.baselineStatusFingerprint),"full_invalid_workspace_base");
      value.baselineStatusFingerprint=binding.baselineStatusFingerprint;
    }
    return write(()=>{
      const row=owned(principal,taskSessionId,"write");
      requireStore(!closed(row.status)&&row.revision===expectedRevision,"full_revision_conflict");
      const previous=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      if(previous){
        const old=parse(previous.value);
        requireStore(old.workspaceId===value.workspaceId&&old.mode===value.mode&&old.workspaceKind===value.workspaceKind,"full_workspace_conflict");
        for(const key of ["rootRef","branch","primaryRootRef","baseCommit","baselineStatusFingerprint"]){
          if(old[key]!==undefined)requireStore(old[key]===value[key],"full_workspace_conflict");
        }
        if(old.state==="ready")requireStore(value.state==="ready"&&old.rootRef===value.rootRef&&old.branch===value.branch,"full_workspace_conflict");
      }
      prepare("INSERT INTO workspaces(session_id,value) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value").run(row.id,json(value));
      prepare("UPDATE sessions SET revision=revision+1,updated_at=? WHERE id=?").run(now(),row.id);
      return {acknowledged:true,revision:row.revision+1,binding:value};
    });
  }
  function revisionWorkspace(principal,taskSessionId,workspaceId,scope){
    const row=owned(principal,taskSessionId,scope);
    const binding=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
    const value=binding?parse(binding.value):null;
    requireStore(value?.workspaceId===workspaceId&&value.state==="ready","full_workspace_conflict");
    return row;
  }
  function readWorkspaceRevision({principal,taskSessionId,workspaceId}){
    return read(()=>{const row=revisionWorkspace(principal,taskSessionId,workspaceId,"read");
      const entry=prepare("SELECT value FROM workspace_revisions WHERE session_id=?").get(row.id);
      return entry?parse(entry.value):null;
    });
  }
  function publishWorkspaceRevision({principal,taskSessionId,workspaceId,expectedGeneration,revision}){
    const value=asContract(validateRevision,revision);
    requireStore(value.workspaceId===workspaceId&&Number.isSafeInteger(expectedGeneration)&&expectedGeneration>=0&&value.generation===expectedGeneration+1,"full_invalid_revision");
    return write(()=>{const row=revisionWorkspace(principal,taskSessionId,workspaceId,"write");
      requireStore(!closed(row.status),"full_session_terminal");
      const old=prepare("SELECT value FROM workspace_revisions WHERE session_id=?").get(row.id);
      requireStore((old?parse(old.value).generation:0)===expectedGeneration,"full_revision_conflict");
      prepare("INSERT INTO workspace_revisions(session_id,value) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value").run(row.id,json(value));
      return {acknowledged:true,revision:value};
    });
  }
  function putClaim(row,value){
      const old=prepare("SELECT value FROM claims WHERE resource_id=? AND session_id=?").get(value.resourceId,row.id);
      if(old){
        const before=parse(old.value);
        requireStore(before.state==="released"||(before.ownerEpoch===value.ownerEpoch&&before.attemptId===value.attemptId),"full_claim_conflict");
        requireStore(!(before.state==="quarantined"&&value.state==="reserved"),"full_claim_requires_reconciliation");
        requireStore(!(before.state==="released"&&value.state==="reserved"&&before.ownerEpoch===value.ownerEpoch&&before.attemptId===value.attemptId),"full_claim_attempt_reused");
      }
      // REL-47 owns canonical resource identities and admission. The store is a
      // second guard against conflicting durable records, not another scheduler.
      if(value.state!=="released"){
        for(const entry of prepare("SELECT value FROM claims WHERE resource_id=? AND session_id<>?").all(value.resourceId,row.id)){
          const other=parse(entry.value);
          requireStore(other.state==="released"||(other.state==="reserved"&&value.state==="reserved"&&other.mode==="read"&&value.mode==="read"),"full_claim_conflict");
        }
      }
      requireStore(old||prepare("SELECT count(*) n FROM claims WHERE session_id=?").get(row.id).n<LIMITS.claims,"full_claim_limit");
      prepare("INSERT INTO claims(resource_id,session_id,value) VALUES(?,?,?) ON CONFLICT(resource_id,session_id) DO UPDATE SET value=excluded.value").run(value.resourceId,row.id,json(value));
      return {acknowledged:true,claim:value};
  }
  function setClaim({principal,taskSessionId,claim}){
    const value=asContract(validateResourceClaim,claim);
    requireStore(value.taskSessionId===taskSessionId,"full_unauthorized");
    return write(()=>{const row=owned(principal,taskSessionId,"write");
      requireStore(!closed(row.status),"full_session_terminal");
      return putClaim(row,value);
    });
  }
  function desktopRequest(row,attemptId,requestFingerprint){
    id(attemptId);requireStore(typeof requestFingerprint==="string"&&/^[a-f0-9]{64}$/.test(requestFingerprint),"full_invalid_desktop_request");
    const key="desktop:"+row.id+":"+attemptId;
    const previous=prepare("SELECT fingerprint,session_id FROM requests WHERE account_id=? AND agent_id=? AND request_key=?").get(row.account_id,row.agent_id,key);
    let receipt=null;
    if(previous){
      try{receipt=parse(previous.fingerprint);}catch{throw new StoreError("full_desktop_receipt_corrupt");}
      requireStore(receipt?.version===1&&identifier(receipt.ownerEpoch)&&receipt.attemptId===attemptId&&["accepted","unknown","settled","not-dispatched"].includes(receipt.deliveryState),"full_desktop_receipt_corrupt");
      requireStore(previous.session_id===row.id&&receipt.fingerprint===requestFingerprint,"full_idempotency_conflict");
    }
    return {key,previous,receipt};
  }
  function desktopClaims(row,attemptId){
    return prepare("SELECT value FROM claims WHERE session_id=?").all(row.id).map(item=>parse(item.value)).filter(claim=>claim.attemptId===attemptId);
  }
  function lookupDesktopAction({principal,taskSessionId,attemptId,requestFingerprint}){
    return read(()=>{
      const row=owned(principal,taskSessionId,"read");scopePrincipal(principal,"desktop_control");
      const {previous,receipt}=desktopRequest(row,attemptId,requestFingerprint);
      if(!previous)return null;
      // Per-request receipt survives reuse of the current resource claim rows.
      return {accepted:true,deliveryState:["settled","not-dispatched"].includes(receipt.deliveryState)?receipt.deliveryState:"unknown",resultRetained:false};
    });
  }
  function beginDesktopAction({principal,taskSessionId,attemptId,requestFingerprint,claims}){
    requireStore(Array.isArray(claims)&&claims.length>=1&&claims.length<=16,"full_invalid_claims");
    const normalized=claims.map(claim=>asContract(validateResourceClaim,claim));
    requireStore(new Set(normalized.map(claim=>claim.resourceId)).size===normalized.length&&normalized.every(claim=>claim.taskSessionId===taskSessionId&&claim.attemptId===attemptId&&claim.ownerEpoch===ownerEpoch&&claim.state==="reserved"),"full_invalid_claims");
    return write(()=>{
      const row=owned(principal,taskSessionId,"write");scopePrincipal(principal,"desktop_control");
      const {key,previous}=desktopRequest(row,attemptId,requestFingerprint);
      if(previous)return {acknowledged:true,accepted:false,deliveryState:"previously-accepted"};
      requireStore(!closed(row.status),"full_session_terminal");
      const record=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id),binding=record?parse(record.value):null;
      requireStore(binding?.workspaceKind==="desktop"&&binding.mode==="none"&&binding.state==="ready","full_workspace_not_ready");
      requireStore(prepare("SELECT count(*) n FROM requests WHERE session_id=?").get(row.id).n<LIMITS.requests,"full_request_limit");
      for(const claim of normalized)putClaim(row,claim);
      prepare("INSERT INTO requests(account_id,agent_id,request_key,fingerprint,session_id) VALUES(?,?,?,?,?)").run(row.account_id,row.agent_id,key,json({version:1,fingerprint:requestFingerprint,attemptId,ownerEpoch,deliveryState:"accepted"}),row.id);
      return {acknowledged:true,accepted:true};
    });
  }
  function finishDesktopAction({principal,taskSessionId,attemptId,requestFingerprint,previousOwnerEpoch,state,notIssued=false}){
    requireStore(["released","quarantined"].includes(state)&&identifier(previousOwnerEpoch)&&typeof notIssued==="boolean","full_invalid_desktop_receipt");
    return write(()=>{
      const row=owned(principal,taskSessionId,"write");scopePrincipal(principal,"desktop_control");
      const {key,previous,receipt}=desktopRequest(row,attemptId,requestFingerprint);
      requireStore(previous,"full_desktop_intent_required");
      requireStore(receipt.ownerEpoch===previousOwnerEpoch,"full_claim_conflict");
      const deliveryState=state==="released"?(notIssued?"not-dispatched":"settled"):"unknown";
      if(["settled","not-dispatched"].includes(receipt.deliveryState)){
        requireStore(receipt.deliveryState===deliveryState,"full_desktop_receipt_conflict");
        return {acknowledged:true,deliveryState};
      }
      const claims=desktopClaims(row,attemptId);
      requireStore(claims.length>0&&claims.every(claim=>claim.ownerEpoch===previousOwnerEpoch),"full_claim_conflict");
      requireStore(state==="released"||claims.every(claim=>claim.state!=="released"),"full_desktop_receipt_conflict");
      for(const claim of claims)putClaim(row,{...claim,state});
      prepare("UPDATE requests SET fingerprint=? WHERE account_id=? AND agent_id=? AND request_key=?").run(json({...receipt,deliveryState}),row.account_id,row.agent_id,key);
      return {acknowledged:true,deliveryState};
    });
  }

  function unresolvedResources(){
    return read(()=>({unresolved:prepare("SELECT count(*) n FROM claims WHERE json_extract(value,'$.state')<>'released'").get().n}));
  }
  // Only the inherited, trusted Core broker calls these methods. The accepted
  // job and ALL resource claims commit together, before a process can launch.
  function lookupOwnedJob({principal,taskSessionId,jobId}){
    return read(()=>{const row=owned(principal,taskSessionId);
      const entry=prepare("SELECT value FROM jobs WHERE job_id=? AND session_id=?").get(id(jobId),row.id);
      return entry?parse(entry.value):null;
    });
  }
  function verificationJobs({principal,taskSessionId}){
    return read(()=>{const row=owned(principal,taskSessionId);
      return prepare("SELECT value FROM jobs WHERE session_id=?").all(row.id).map(x=>parse(x.value)).filter(j=>j.verification).map(j=>({jobId:j.jobId,state:j.state,checkId:j.verification.check.checkId,actionRef:j.verification.check.actionRef,preparedAt:j.verification.preparedAt,observedAt:j.verification.observedAt}));
    });
  }
  function reserveOwnedJob({principal,taskSessionId,workspaceId,jobId,attemptId,requestFingerprint,claims,verification,recovery}){
    const value=asContract(newJob,{jobId,attemptId,ownerEpoch});
    requireStore(typeof requestFingerprint==="string"&&/^[a-f0-9]{64}$/.test(requestFingerprint),"full_invalid_job_request");
    if(recovery!==undefined)requireStore(validNativeRecovery(recovery),"full_invalid_job_recovery");
    requireStore(Array.isArray(claims)&&claims.length>0&&claims.length<=16,"full_invalid_claims");
    const normalized=claims.map(claim=>asContract(validateResourceClaim,claim));
    requireStore(new Set(normalized.map(c=>c.resourceId)).size===normalized.length&&normalized.every(c=>c.taskSessionId===taskSessionId&&c.attemptId===attemptId&&c.ownerEpoch===ownerEpoch&&c.state==="reserved"),"full_invalid_claims");
    return write(()=>{
      const row=owned(principal,taskSessionId,"terminal");scopePrincipal(principal,"write");
      const old=prepare("SELECT session_id,value FROM jobs WHERE job_id=?").get(jobId);
      if(old){const previous=parse(old.value);
        requireStore(old.session_id===row.id&&previous.requestFingerprint===requestFingerprint,"full_idempotency_conflict");
        return {acknowledged:true,disposition:"retry",job:previous};
      }
      requireStore(!closed(row.status),"full_session_terminal");
      const binding=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      requireStore(binding&&parse(binding.value).workspaceId===workspaceId&&parse(binding.value).state==="ready","full_workspace_not_ready");
      requireStore(prepare("SELECT count(*) n FROM jobs WHERE session_id=?").get(row.id).n<LIMITS.jobs,"full_job_limit");
      for(const claim of normalized)putClaim(row,claim);
      if(verification!==undefined){
        const plan=parse(row.facts).verificationPlan;
        requireStore(plan&&verification.planFingerprint===fingerprint(plan)&&verification.revision.workspaceId===workspaceId&&verification.observationState==="before-observed","full_verification_plan_changed");
        const revision=prepare("SELECT value FROM workspace_revisions WHERE session_id=?").get(row.id);
        requireStore(revision&&json(parse(revision.value))===json(verification.revision),"full_verification_revision_changed");
      }
      const job={...value,requestFingerprint,...(verification?{verification}:{}),...(recovery?{recovery:{protocol:recovery.protocol,token:recovery.token}}:{})};
      prepare("INSERT INTO jobs(job_id,session_id,value) VALUES(?,?,?)").run(jobId,row.id,json(job));
      return {acknowledged:true,disposition:"accepted",job};
    });
  }
  function finishOwnedJob({principal,taskSessionId,jobId,event,verificationOutcome}){
    return write(()=>{
      const row=owned(principal,taskSessionId,"terminal");scopePrincipal(principal,"write");
      const previous=jobRow(principal,taskSessionId,jobId,"terminal");
      requireStore(previous.requestFingerprint&&previous.ownerEpoch===ownerEpoch,"full_job_owner_mismatch");
      requireStore(["exited","cancelled","outcome-unknown"].includes(event?.state),"full_invalid_job_outcome");
      const claims=prepare("SELECT value FROM claims WHERE session_id=?").all(row.id).map(x=>parse(x.value))
        .filter(c=>c.attemptId===previous.attemptId&&c.ownerEpoch===previous.ownerEpoch);
      requireStore(claims.length>0,"full_claim_not_active");
      // A lost finish ACK is reconciled from already committed terminal data,
      // never by replaying an OS action.
      if(jobIsSettled(previous)){
        const sameOutcome=previous.state==="exited"?previous.exitCode===event.exitCode:
          previous.state==="cancelled"?event.stopConfirmed===true&&previous.stopReason===event.stopReason:event.stopConfirmed===true;
        requireStore(event.jobId===previous.jobId&&event.attemptId===previous.attemptId&&event.ownerEpoch===previous.ownerEpoch&&event.state===previous.state&&
          sameOutcome&&claims.every(c=>c.state==="released"),"full_job_outcome_conflict");
        return {acknowledged:true,job:previous,released:true};
      }
      const next=applyJobEvent(previous,event);
      requireStore(next!==previous,"full_invalid_job_event");
      const terminal=jobIsSettled(next);
      if(next.state==="cancelled"){
        requireStore(["cancelled","timed-out"].includes(event.stopReason),"full_invalid_job_outcome");
        next.stopReason=event.stopReason;
      }
      if(previous.verification&&terminal&&next.state==="outcome-unknown"){
        next.verification={...previous.verification,observationState:"unknown",observedAt:now()};
      }else if(previous.verification&&terminal){
        requireStore(verificationOutcome&&["stable","changed","unknown"].includes(verificationOutcome.observationState)&&typeof verificationOutcome.observedAt==="string"&&Number.isFinite(Date.parse(verificationOutcome.observedAt)),"full_verification_observation_required");
        next.verification={...previous.verification,observationState:verificationOutcome.observationState,observedAt:verificationOutcome.observedAt};
      }
      for(const claim of claims)putClaim(row,{...claim,state:terminal?"released":"quarantined"});
      prepare("UPDATE jobs SET value=? WHERE job_id=? AND session_id=?").run(json(next),jobId,row.id);
      return {acknowledged:true,job:next,released:terminal};
    });
  }

  // Inherited Core IPC only. This contains no command/output, and is never
  // available through a public account-wide enumeration endpoint.
  function listRecoverableJobs({after="",limit=32}={}) {
    requireStore((after===""||identifier(after))&&Number.isSafeInteger(limit)&&limit>=1&&limit<=32,"full_invalid_page");
    return read(()=>{
      const protocols=NATIVE_RECOVERY_PROTOCOLS.map(()=>"?").join(",");
      const rows=prepare("SELECT j.job_id,j.session_id,j.value,s.account_id,s.agent_id FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE j.job_id>? AND json_extract(j.value,'$.requestFingerprint') IS NOT NULL AND json_extract(j.value,'$.recovery.protocol') IN ("+protocols+") AND json_extract(j.value,'$.state') NOT IN ('exited','cancelled') AND NOT (json_extract(j.value,'$.state')='outcome-unknown' AND COALESCE(json_extract(j.value,'$.stopConfirmed'),0)=1) ORDER BY j.job_id LIMIT ?").all(after,...NATIVE_RECOVERY_PROTOCOLS,limit+1);
      return {items:rows.slice(0,limit).map(row=>{const job=parse(row.value);return {accountId:row.account_id,agentId:row.agent_id,taskSessionId:row.session_id,jobId:job.jobId,attemptId:job.attemptId,ownerEpoch:job.ownerEpoch,recovery:job.recovery};}),next:rows.length>limit?rows[limit-1].job_id:null};
    });
  }
  function recoverOwnedJob({taskSessionId,jobId,attemptId,previousOwnerEpoch,proof}) {
    return write(()=>{
      const row=prepare("SELECT * FROM sessions WHERE id=?").get(id(taskSessionId));
      requireStore(row,"full_unauthorized");
      const entry=prepare("SELECT value FROM jobs WHERE job_id=? AND session_id=?").get(id(jobId),row.id);
      requireStore(entry,"full_unauthorized");const previous=parse(entry.value);
      requireStore(previous.requestFingerprint&&previous.attemptId===attemptId&&previous.ownerEpoch===previousOwnerEpoch&&validNativeRecovery(previous.recovery),"full_job_owner_mismatch");
      const stoppedUnknown=previous.recovery.protocol==="linux-pidns-guard-v1"&&proof?.reason==="outcome-unknown"&&proof.exitCode===undefined;
      requireStore(proof?.treeStopped===true&&proof.protocol===previous.recovery.protocol&&proof.token===previous.recovery.token&&
        (stoppedUnknown||(["exited","cancelled","timed-out"].includes(proof.reason)&&Number.isSafeInteger(proof.exitCode)&&proof.exitCode>=0&&proof.exitCode<=0xffffffff)),"full_job_reconciliation_required");
      const claims=prepare("SELECT value FROM claims WHERE session_id=?").all(row.id).map(x=>parse(x.value)).filter(c=>c.attemptId===attemptId&&c.ownerEpoch===previousOwnerEpoch);
      requireStore(claims.length>0,"full_claim_not_active");
      if(jobIsSettled(previous)){
        requireStore(claims.every(c=>c.state==="released"),"full_job_outcome_conflict");
        return {acknowledged:true,released:true,job:previous};
      }
      const event={jobId,attemptId,ownerEpoch:previousOwnerEpoch,sequence:previous.lastSequence+1,...(proof.reason==="exited"?{state:"exited",exitCode:proof.exitCode}:stoppedUnknown?{state:"outcome-unknown",stopConfirmed:true}:{state:"cancelled",stopConfirmed:true})};
      const next=applyJobEvent(previous,event);requireStore(next!==previous,"full_invalid_job_event");
      if(next.state==="cancelled")next.stopReason=proof.reason;
      next.recoveredAt=now();
      // A recovered exit code does not supply the missed post-execution input
      // observation; recovery can never manufacture a fresh passing check.
      if(previous.verification)next.verification={...previous.verification,observationState:"unknown",observedAt:next.recoveredAt};
      for(const claim of claims)putClaim(row,{...claim,state:"released"});
      prepare("UPDATE jobs SET value=? WHERE job_id=? AND session_id=?").run(json(next),jobId,row.id);
      return {acknowledged:true,released:true,job:next};
    });
  }

  function registerJob({principal,taskSessionId,jobId,attemptId,ownerEpoch:jobEpoch}){
    const value=asContract(newJob,{jobId,attemptId,ownerEpoch:jobEpoch});
    return write(()=>{
      const row=owned(principal,taskSessionId,"terminal");
      requireStore(!closed(row.status),"full_session_terminal");
      const old=prepare("SELECT session_id,value FROM jobs WHERE job_id=?").get(jobId);
      if(old){const previous=parse(old.value);requireStore(old.session_id===row.id&&previous.attemptId===attemptId&&previous.ownerEpoch===jobEpoch,"full_job_conflict");return {acknowledged:true,job:previous};}
      requireStore(prepare("SELECT count(*) n FROM jobs WHERE session_id=?").get(row.id).n<LIMITS.jobs,"full_job_limit");
      prepare("INSERT INTO jobs(job_id,session_id,value) VALUES(?,?,?)").run(jobId,row.id,json(value));
      return {acknowledged:true,job:value};
    });
  }
  function jobRow(principal,taskSessionId,jobId,scope){
    const row=owned(principal,taskSessionId,scope);
    const entry=prepare("SELECT value FROM jobs WHERE job_id=? AND session_id=?").get(id(jobId),row.id);
    requireStore(entry,"full_unauthorized");
    return parse(entry.value);
  }
  function getJob({principal,taskSessionId,jobId}){return read(()=>jobRow(principal,taskSessionId,jobId,"read"));}
  function cancellationTarget({principal,taskSessionId,jobId}){return read(()=>jobRow(principal,taskSessionId,jobId,"terminal"));}
  function recordJobEvent({principal,taskSessionId,jobId,event}){
    // Stopped-unknown proof must use atomic finish/recover with claim release.
    requireStore(!(event?.state==="outcome-unknown"&&event.stopConfirmed===true),"full_invalid_job_event");
    return write(()=>{
      const previous=jobRow(principal,taskSessionId,jobId,"terminal");
      const value=applyJobEvent(previous,event);
      if(value!==previous)prepare("UPDATE jobs SET value=? WHERE job_id=? AND session_id=?").run(json(value),jobId,taskSessionId);
      return {acknowledged:true,applied:value!==previous,job:value};
    });
  }
  function appendHistory({principal,taskSessionId,events,gap=false}){
    requireStore(Array.isArray(events)&&events.length<=LIMITS.historyBatch,"full_history_batch_limit");
    const normalized=events.map(value=>normalizeHistory(value,taskSessionId));
    return write(()=>{
      const row=owned(principal,taskSessionId,"write");
      let seq=row.history_seq,floor=row.history_floor;
      if(gap){seq++;floor=seq;prepare("DELETE FROM history WHERE session_id=?").run(row.id);}
      const insert=prepare("INSERT INTO history(session_id,seq,event) VALUES(?,?,?) ON CONFLICT DO NOTHING");
      for(const value of normalized)if(insert.run(row.id,seq+1,json(value)).changes===1)seq++;
      floor=Math.max(floor,seq-historyLimit);
      prepare("DELETE FROM history WHERE session_id=? AND seq<=?").run(row.id,floor);
      prepare("UPDATE sessions SET history_seq=?,history_floor=? WHERE id=?").run(seq,floor,row.id);
      return {acknowledged:true,sequence:seq,gap:floor>0};
    });
  }
  // Private binding projection: same scoped store read without loading jobs,
  // claims, history or serializing durable task facts for admission checks.
  function workspaceSnapshot({principal,taskSessionId}){
    return read(()=>{
      const row=owned(principal,taskSessionId);
      const workspace=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      return {session:{revision:row.revision,status:row.status},workspace:workspace?parse(workspace.value):null};
    });
  }
  function snapshot({principal,taskSessionId,consumerId,cursor}){
    id(consumerId);
    return read(()=>{
      const row=owned(principal,taskSessionId);
      let valid=false;
      if(cursor){try{const c=validateConsumerCursor(cursor);valid=c.consumerId===consumerId&&cursor.taskSessionId===row.id&&c.producerEpoch===ownerEpoch&&Number.isSafeInteger(cursor.revision)&&cursor.revision>=1&&cursor.revision<=row.revision&&c.sequence>=row.history_floor&&c.sequence<=row.history_seq;}catch{}}
      // Full durable facts on every request; history delta is an optional bounded projection.
      const from=valid?cursor.sequence:row.history_floor;
      const workspace=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      const jobs=prepare("SELECT value FROM jobs WHERE session_id=? ORDER BY job_id").all(row.id).map(x=>parse(x.value));
      const claims=prepare("SELECT value FROM claims WHERE session_id=? ORDER BY resource_id").all(row.id).map(x=>parse(x.value));
      // An unknown outcome still needs attention even after containment is
      // settled. Claim summary separately reports whether effects are fenced.
      const unresolvedJob=job=>!["exited","cancelled"].includes(job.state);
      const unresolvedClaim=claim=>claim.state!=="released";
      jobs.sort((a,b)=>Number(unresolvedJob(b))-Number(unresolvedJob(a)));
      claims.sort((a,b)=>Number(unresolvedClaim(b))-Number(unresolvedClaim(a)));
      const output={session:publicSession(row),workspace:workspace?parse(workspace.value):null,jobs:[],claims:[],history:[],gap:!valid,historyOmitted:0,
        jobSummary:{total:jobs.length,unresolved:jobs.filter(unresolvedJob).length,omitted:jobs.length},
        claimSummary:{total:claims.length,unresolved:claims.filter(unresolvedClaim).length,omitted:claims.length},
        cursor:{taskSessionId:row.id,consumerId,producerEpoch:ownerEpoch,sequence:row.history_seq,revision:row.revision},
        provenance:{source:"local-session-store",schemaVersion:STORE_SCHEMA_VERSION,ownerEpoch,revision:row.revision},
        retainedByModel:false};
      let size=Buffer.byteLength(json(output));
      const entries=prepare("SELECT seq,event FROM history WHERE session_id=? AND seq>? ORDER BY seq DESC LIMIT ?").all(row.id,from,historyLimit);
      // Preserve all durable facts, prioritize unresolved jobs/claims, then include
      // the most recent bounded history. Omitted records are available via list.
      for(const [items,key,summary] of [[jobs,"jobs",output.jobSummary],[claims,"claims",output.claimSummary]]) {
        for(const item of items) {
          const bytes=Buffer.byteLength(json(item))+1;
          if(output[key].length>=24||size+bytes>LIMITS.snapshotBytes-4096)break;
          output[key].push(item);size+=bytes;summary.omitted--;
        }
      }
      for(const entry of entries){
        const value={...parse(entry.event),storeSequence:entry.seq};const bytes=Buffer.byteLength(json(value))+1;
        if(size+bytes>LIMITS.snapshotBytes-256){output.historyOmitted++;continue;}
        output.history.unshift(value);size+=bytes;}
      if(output.historyOmitted||output.jobSummary.omitted||output.claimSummary.omitted)output.gap=true;
      return output;
    });
  }
  function acknowledgeConsumer({principal,taskSessionId,consumerId,cursor,revision}){
    const c=asContract(validateConsumerCursor,cursor);
    requireStore(id(consumerId)===c.consumerId&&cursor.taskSessionId===taskSessionId&&cursor.revision===revision&&c.producerEpoch===ownerEpoch,"full_invalid_cursor");
    return write(()=>{
      const row=owned(principal,taskSessionId);
      requireStore(c.sequence>=row.history_floor&&c.sequence<=row.history_seq&&Number.isSafeInteger(revision)&&revision>=1&&revision<=row.revision,"full_invalid_cursor");
      const old=prepare("SELECT epoch,sequence,revision FROM consumers WHERE session_id=? AND consumer_id=?").get(row.id,consumerId);
      requireStore(old||prepare("SELECT count(*) n FROM consumers WHERE session_id=?").get(row.id).n<LIMITS.consumers,"full_consumer_limit");
      if(old?.epoch===ownerEpoch)requireStore(c.sequence>=old.sequence&&revision>=old.revision,"full_cursor_regression");
      prepare("INSERT INTO consumers(session_id,consumer_id,epoch,sequence,revision,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,consumer_id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence,revision=excluded.revision,updated_at=excluded.updated_at").run(row.id,consumerId,ownerEpoch,c.sequence,revision,now());
      return {acknowledged:true,retainedByModel:false};
    });
  }
  function listSessions({principal,after="",limit=32,monitorSessionIds}){
    const p=scopePrincipal(principal,"read"),monitor=monitorSessionIds!==undefined;
    requireStore((after===""||identifier(after))&&Number.isSafeInteger(limit)&&limit>=1&&limit<=32,"full_invalid_page");
    requireStore(!monitor||Array.isArray(monitorSessionIds)&&monitorSessionIds.length<=128&&monitorSessionIds.every(identifier)&&new Set(monitorSessionIds).size===monitorSessionIds.length,"full_invalid_page");
    return read(()=>{
      // Filter automatic chat sessions before pagination. The durable history
      // and normal session.list remain unchanged, and explicit tasks stay visible.
      const automatic="EXISTS(SELECT 1 FROM requests r WHERE r.session_id=s.id AND r.request_key GLOB 'auto-chat-act_*' AND length(r.request_key)=34)";
      const rows=monitor
        ?prepare("SELECT s.id,s.title,s.project_key,s.status,s.revision,s.updated_at,"+automatic+" AS automatic FROM sessions s WHERE s.account_id=? AND s.agent_id=? AND s.id>? AND (s.id IN (SELECT value FROM json_each(?)) OR NOT "+automatic+") ORDER BY s.id LIMIT ?").all(p.accountId,p.agentId,after,JSON.stringify(monitorSessionIds),limit+1)
        :prepare("SELECT id,title,project_key,status,revision,updated_at FROM sessions WHERE account_id=? AND agent_id=? AND id>? ORDER BY id LIMIT ?").all(p.accountId,p.agentId,after,limit+1);
      return {items:rows.slice(0,limit).map(row=>({taskSessionId:row.id,title:row.title,projectKey:row.project_key,status:row.status,revision:row.revision,updatedAt:row.updated_at,...(monitor?{automatic:row.automatic===1}:{})})),next:rows.length>limit?rows[limit-1].id:null};
    });
  }
  function listJobs({principal,taskSessionId,after="",limit=32}){
    requireStore((after===""||identifier(after))&&Number.isSafeInteger(limit)&&limit>=1&&limit<=32,"full_invalid_page");
    return read(()=>{const row=owned(principal,taskSessionId);const entries=prepare("SELECT job_id,value FROM jobs WHERE session_id=? AND job_id>? ORDER BY job_id LIMIT ?").all(row.id,after,limit+1);
      return {items:entries.slice(0,limit).map(x=>parse(x.value)),next:entries.length>limit?entries[limit-1].job_id:null};});
  }
  function listClaims({principal,taskSessionId,after="",limit=32}){
    requireStore((after===""||identifier(after))&&Number.isSafeInteger(limit)&&limit>=1&&limit<=32,"full_invalid_page");
    return read(()=>{const row=owned(principal,taskSessionId);const entries=prepare("SELECT resource_id,value FROM claims WHERE session_id=? AND resource_id>? ORDER BY resource_id LIMIT ?").all(row.id,after,limit+1);
      return {items:entries.slice(0,limit).map(x=>parse(x.value)),next:entries.length>limit?entries[limit-1].resource_id:null};});
  }
  // Trusted host only: this raw dataset contains private workspace/recovery
  // metadata. Project it before hashing, paging or crossing the public boundary.
  // There is no asynchronous yield between these reads in the sole store writer.
  function readSessionExport({principal,taskSessionId,confirmed=false}={}){
    requireStore(confirmed===true,"full_export_confirmation_required");
    return read(()=>{
      const row=owned(principal,taskSessionId);
      const workspace=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      const revision=prepare("SELECT value FROM workspace_revisions WHERE session_id=?").get(row.id);
      const jobs=prepare("SELECT value FROM jobs WHERE session_id=? ORDER BY job_id LIMIT ?").all(row.id,LIMITS.jobs+1);
      const claims=prepare("SELECT value FROM claims WHERE session_id=? ORDER BY resource_id LIMIT ?").all(row.id,LIMITS.claims+1);
      const history=prepare("SELECT seq,event FROM history WHERE session_id=? ORDER BY seq LIMIT ?").all(row.id,LIMITS.history+1);
      requireStore(jobs.length<=LIMITS.jobs&&claims.length<=LIMITS.claims&&history.length<=LIMITS.history,"full_export_limit");
      return {schemaVersion:STORE_SCHEMA_VERSION,ownerEpoch,session:publicSession(row),
        workspace:workspace?parse(workspace.value):null,workspaceRevision:revision?parse(revision.value):null,
        jobs:jobs.map(item=>parse(item.value)),claims:claims.map(item=>parse(item.value)),
        history:history.map(item=>({...parse(item.event),storeSequence:item.seq})),
        historyFloor:row.history_floor,historySequence:row.history_seq};
    });
  }
  function deletableSession({principal,taskSessionId,confirmed=false,expectedRevision}={}){
    requireStore(confirmed===true,"full_delete_confirmation_required");
    const row=owned(principal,taskSessionId,"write");
    if(expectedRevision!==undefined){
      requireStore(Number.isSafeInteger(expectedRevision)&&expectedRevision>=1,"full_revision_required");
      requireStore(row.revision===expectedRevision,"full_revision_conflict");
    }
    requireStore(closed(row.status),"full_session_active");
    for(const job of prepare("SELECT value FROM jobs WHERE session_id=?").all(row.id))
      requireStore(jobIsSettled(parse(job.value)),"full_jobs_unresolved");
    for(const claim of prepare("SELECT value FROM claims WHERE session_id=?").all(row.id))
      requireStore(parse(claim.value).state==="released","full_resources_unresolved");
    return row;
  }
  function checkDeleteSession(args){
    return read(()=>{
      const row=deletableSession(args);
      const workspace=prepare("SELECT value FROM workspaces WHERE session_id=?").get(row.id);
      return {allowed:true,taskSessionId:row.id,revision:row.revision,status:row.status,workspace:workspace?parse(workspace.value):null};
    });
  }
  function deleteSession(args){
    return write(()=>{
      // The precheck is advisory, never a reusable authority token. Repeat all
      // guards in the same transaction as DELETE and acknowledge only COMMIT.
      const row=deletableSession(args);
      const removed=prepare("DELETE FROM sessions WHERE id=? AND revision=?").run(row.id,row.revision);
      requireStore(removed.changes===1,"full_revision_conflict");
      // previous_id is historical metadata, not a cascade relation. Successors
      // survive and may refer to an explicitly deleted, unavailable predecessor.
      // This logical deletion never touches workspace/Git files or OS leases.
      return {acknowledged:true};
    });
  }
  function close(){
    if(disposed)return;
    try{transaction(db,()=>{guard();reconcileUncertain(db);prepare("UPDATE store_owner SET epoch=NULL WHERE id=1").run();});}
    finally{disposed=true;statements.clear();try{db.close();}finally{ownerGuard.close();}}
  }
  return Object.freeze({schemaVersion:STORE_SCHEMA_VERSION,ownerEpoch,ensure,checkpoint,setWorkspace,readWorkspaceRevision,publishWorkspaceRevision,setClaim,lookupDesktopAction,beginDesktopAction,finishDesktopAction,unresolvedResources,listRecoverableJobs,recoverOwnedJob,lookupOwnedJob,verificationJobs,reserveOwnedJob,finishOwnedJob,registerJob,getJob,cancellationTarget,recordJobEvent,listJobs,listClaims,appendHistory,snapshot,workspaceSnapshot,acknowledgeConsumer,listSessions,readSessionExport,checkDeleteSession,deleteSession,close});
}
