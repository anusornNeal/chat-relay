import {createAuthorizedFullInvocation} from "../packages/full-contracts/remote-session.mjs";
import {validAutomaticSessionContext} from "../packages/full-contracts/auto-session.mjs";

// This cache does not grant access to any file or effect. The Worker has already
// checked read+write for the enclosing call; the local host owns the durable
// session. A stable idempotency key reuses the same session after Core restart.
const MAX_BINDINGS=128,MAX_PENDING=16;
const validId=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
export function createAutomaticSessionBinding({agentId,dispatch,available=()=>true}){
  const cached=new Map(),pending=new Map();
  const keyOf=context=>JSON.stringify([context.accountId,context.activityId]);
  const touch=(key,value)=>{
    cached.delete(key);cached.set(key,value);
    while(cached.size>MAX_BINDINGS)cached.delete(cached.keys().next().value);
  };
  function lookup(context){
    if(!validAutomaticSessionContext(context)||!available())return null;
    const key=keyOf(context),prior=cached.get(key);
    if(!prior)return null;
    touch(key,prior);return prior.id;
  }
  async function resolve(context){
    if(!validAutomaticSessionContext(context)||!available())return null;
    const prior=lookup(context);if(prior)return prior;
    const key=keyOf(context);
    if(pending.has(key))return pending.get(key);
    if(pending.size>=MAX_PENDING)return null;
    const {accountId,activityId}=context;
    const work=Promise.resolve().then(async()=>{
      const invocation=createAuthorizedFullInvocation({operation:"full.session.ensure",input:{
        intent:"create",idempotencyKey:"auto-chat-"+activityId,title:"Chat "+activityId.slice(-8)
      }},{accountId,agentId});
      const result=await dispatch(invocation);
      const session=result?.result?.session;
      if(result?.ok!==true||result.result.acknowledged!==true||!validId(session?.taskSessionId)||
        session.accountId!==accountId||session.agentId!==agentId)return null;
      touch(key,{id:session.taskSessionId,accountId});return session.taskSessionId;
    }).catch(()=>null).finally(()=>pending.delete(key));
    pending.set(key,work);
    return work;
  }
  function forget(accountId,taskSessionId){
    for(const [key,row] of cached)if(row.accountId===accountId&&row.id===taskSessionId)cached.delete(key);
  }
  return Object.freeze({lookup,resolve,forget});
}
