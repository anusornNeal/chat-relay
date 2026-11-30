import test from "node:test";
import assert from "node:assert/strict";
import {FULL_API_VERSION,FULL_PACKAGE,negotiateManifest} from "../../packages/full-contracts/index.mjs";
import {
  parseRemoteFullRequest,createAuthorizedFullInvocation,parseAuthorizedFullInvocation,
  REMOTE_FULL_OPERATIONS,REMOTE_SESSION_OPERATIONS,REMOTE_SESSION_LIFECYCLE_OPERATIONS,
  REMOTE_FULL_CAPABILITIES
} from "../../packages/full-contracts/remote-session.mjs";

const identity={accountId:"account-a",agentId:"agent-a"};
const request=(operation,input)=>({operation,input});
const exportInput=()=>({taskSessionId:"session-a",confirmed:true});
const deleteInput=()=>({taskSessionId:"session-a",confirmed:true,expectedRevision:7});
const rejects=(fn,code)=>assert.throws(fn,error=>error?.code===code);

test("session lifecycle requires explicit task and boolean confirmation before authority is created",()=>{
  for(const [operation,input,confirmationCode] of [
    ["full.session.export",exportInput,"full_export_confirmation_required"],
    ["full.session.delete",deleteInput,"full_delete_confirmation_required"]
  ]){
    assert.equal(parseRemoteFullRequest(request(operation,input())).input.confirmed,true);
    const absent=input();delete absent.confirmed;
    rejects(()=>createAuthorizedFullInvocation(request(operation,absent),identity),confirmationCode);
    for(const confirmed of [false,null,0,1,"true"])
      rejects(()=>createAuthorizedFullInvocation(request(operation,{...input(),confirmed}),identity),confirmationCode);
    const missing=input();delete missing.taskSessionId;
    rejects(()=>parseRemoteFullRequest(request(operation,missing)),"full_invalid_session_id");
    for(const taskSessionId of ["",null,{}, "../other-session"])
      rejects(()=>parseRemoteFullRequest(request(operation,{...input(),taskSessionId})),"full_invalid_session_id");
  }
});

test("public lifecycle input cannot choose provider authority, storage targets or deletion policy",()=>{
  for(const [operation,input] of [["full.session.export",exportInput],["full.session.delete",deleteInput]]){
    for(const [field,value] of Object.entries({
      principal:{...identity,scopes:["read","write"]},accountId:"foreign",ownerEpoch:"foreign-epoch",
      rootRef:"/private",workspaceId:"workspace-other",exportPath:"/tmp/export.json",purgeFiles:true,
      stopConfirmed:true,recovery:{protocol:"private"},records:[],limit:100000
    }))
      rejects(()=>parseRemoteFullRequest(request(operation,{...input(),[field]:value})),"full_invalid_remote_input");
  }
  rejects(()=>parseRemoteFullRequest(request("full.session.export",{...exportInput(),expectedRevision:7})),"full_invalid_remote_input");
  rejects(()=>parseRemoteFullRequest(request("full.session.delete",{...deleteInput(),cursor:"abc"})),"full_invalid_remote_input");
  rejects(()=>parseRemoteFullRequest(request("full.internal.session.delete",deleteInput())),"full_capability_unavailable");
});

test("session export cursor is opaque bounded base64url, distinct from a consumer ACK cursor",()=>{
  for(const cursor of ["a","eyJ2IjoxfQ","_-09AZaz","a".repeat(512)]){
    const parsed=parseRemoteFullRequest(request("full.session.export",{...exportInput(),cursor}));
    assert.equal(parsed.input.cursor,cursor);
    assert.deepEqual(parsed.requiredScopes,["read"]);
  }
  for(const cursor of ["",null,0,{},[],{consumerId:"consumer-a",producerEpoch:"old",sequence:0},
    "a".repeat(513),"a=","a/b","a+b","a b","a\nb","ก"]){
    rejects(()=>parseRemoteFullRequest(request("full.session.export",{...exportInput(),cursor})),"full_invalid_cursor");
  }
});

test("session deletion requires an explicit positive safe revision without numeric coercion",()=>{
  for(const expectedRevision of [1,7,Number.MAX_SAFE_INTEGER])
    assert.equal(parseRemoteFullRequest(request("full.session.delete",{...deleteInput(),expectedRevision})).input.expectedRevision,expectedRevision);
  const absent=deleteInput();delete absent.expectedRevision;
  rejects(()=>parseRemoteFullRequest(request("full.session.delete",absent)),"full_revision_required");
  for(const expectedRevision of [undefined,null,0,-1,1.5,"7",true,Number.MAX_SAFE_INTEGER+1,NaN,Infinity]){
    rejects(()=>parseRemoteFullRequest(request("full.session.delete",{...deleteInput(),expectedRevision})),"full_revision_required");
  }
});

test("lifecycle Worker and agent authority require read for export and read/write for delete only",()=>{
  const exported=createAuthorizedFullInvocation(request("full.session.export",exportInput()),identity);
  const deleted=createAuthorizedFullInvocation(request("full.session.delete",deleteInput()),identity);
  assert.deepEqual(exported.principal.scopes,["read"]);
  assert.deepEqual(deleted.principal.scopes,["read","write"]);
  assert.deepEqual(parseAuthorizedFullInvocation(exported,identity.agentId).principal,exported.principal);
  assert.deepEqual(parseAuthorizedFullInvocation(deleted,identity.agentId).principal,deleted.principal);
  for(const scopes of [[],["write"],["read"],["read","write","terminal"],["read","write","desktop_control"]])
    rejects(()=>parseAuthorizedFullInvocation({...deleted,principal:{...deleted.principal,scopes}},identity.agentId),"full_unauthorized");
  for(const scopes of [[],["write"],["read","write"],["read","terminal"]])
    rejects(()=>parseAuthorizedFullInvocation({...exported,principal:{...exported.principal,scopes}},identity.agentId),"full_unauthorized");
  rejects(()=>parseAuthorizedFullInvocation(deleted,"different-agent"),"full_unauthorized");
  rejects(()=>parseAuthorizedFullInvocation({...deleted,principal:{...deleted.principal,confirmed:true}},identity.agentId),"full_unauthorized");
});

test("optional session lifecycle negotiation preserves the legacy mandatory operation set",()=>{
  const legacyOperations=[
    "full.session.ensure","full.session.list","full.session.snapshot","full.session.acknowledge",
    "full.task.checkpoint","full.task.plan","full.task.phase","full.task.narrative","full.task.status"
  ];
  assert.deepEqual(REMOTE_SESSION_OPERATIONS,legacyOperations);
  assert.deepEqual(REMOTE_SESSION_LIFECYCLE_OPERATIONS,["full.session.export","full.session.delete"]);
  assert.deepEqual(REMOTE_FULL_OPERATIONS.slice(-2),REMOTE_SESSION_LIFECYCLE_OPERATIONS);
  assert.equal(REMOTE_FULL_CAPABILITIES.includes("full.sessions.lifecycle"),true);

  const oldCapabilities=["full.host","full.sessions"];
  const manifest={
    packageName:FULL_PACKAGE,apiVersion:FULL_API_VERSION,version:"1.0.0",
    coreVersions:["1.0.0"],platform:"win32",arch:"x64",sha256:"a".repeat(64),
    sizeBytes:1024,capabilities:oldCapabilities
  };
  const target={coreVersion:"1.0.0",platform:"win32",arch:"x64",supportedCapabilities:REMOTE_FULL_CAPABILITIES};
  const old=negotiateManifest(manifest,target);
  assert.deepEqual(old.capabilities,oldCapabilities);
  assert.equal(old.capabilities.includes("full.sessions.lifecycle"),false);
  const current=negotiateManifest({...manifest,capabilities:[...oldCapabilities,"full.sessions.lifecycle"]},target);
  assert.equal(current.capabilities.includes("full.sessions.lifecycle"),true);
  const oldCore=negotiateManifest({...manifest,capabilities:[...oldCapabilities,"full.sessions.lifecycle"]},{...target,supportedCapabilities:oldCapabilities});
  assert.deepEqual(oldCore.capabilities,oldCapabilities);
});
