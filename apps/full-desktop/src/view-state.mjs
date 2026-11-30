const KEY="relay-full-view:v1";
const validId=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
export const TABS=Object.freeze(["Activity","Changes","Output","Evidence"]);
export function createViewStateStore(storage){
  const clear=()=>{try{storage.removeItem(KEY);}catch{}};
  function read(scopeId){
    try{
      const text=storage.getItem(KEY);
      if(!text)return null;
      if(text.length>2048){clear();return null;}
      const value=JSON.parse(text);
      if(!validId(scopeId)||value.scopeId!==scopeId||!validId(value.selectedId)||!TABS.includes(value.tab)){clear();return null;}
      const scroll=Object.fromEntries(TABS.map(tab=>[tab,Number.isFinite(value.scroll?.[tab])?Math.min(1e7,Math.max(0,value.scroll[tab])):0]));
      return {scopeId,selectedId:value.selectedId,tab:value.tab,scroll};
    }catch{clear();return null;}
  }
  function write(scopeId,selectedId,tab,scroll={}){
    if(!validId(scopeId)||!validId(selectedId)){clear();return;}
    const value={scopeId,selectedId,tab:TABS.includes(tab)?tab:"Activity",scroll:Object.fromEntries(TABS.map(name=>[name,Number.isFinite(scroll[name])?Math.min(1e7,Math.max(0,scroll[name])):0]))};
    try{storage.setItem(KEY,JSON.stringify(value));}catch{}
  }
  return {read,write,clear};
}
