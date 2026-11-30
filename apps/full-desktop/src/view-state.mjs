const KEY="relay-full-view:v1";
const validId=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const scrollValue=value=>Number.isFinite(value)?Math.min(1e7,Math.max(0,value)):0;
export const TABS=Object.freeze(["Activity","Changes","Output","Evidence"]);
export function createViewStateStore(storage){
  // One last successful metadata write only; never retain session/output bodies.
  let written=null;
  const clear=()=>{written=null;try{storage.removeItem(KEY);}catch{}};
  function read(scopeId){
    written=null;
    try{
      const text=storage.getItem(KEY);
      if(!text)return null;
      if(text.length>2048){clear();return null;}
      const value=JSON.parse(text);
      if(!validId(scopeId)||value.scopeId!==scopeId||!validId(value.selectedId)||!TABS.includes(value.tab)){clear();return null;}
      const scroll=Object.fromEntries(TABS.map(tab=>[tab,scrollValue(value.scroll?.[tab])]));
      return {scopeId,selectedId:value.selectedId,tab:value.tab,scroll};
    }catch{clear();return null;}
  }
  function write(scopeId,selectedId,tab,scroll={}){
    if(!validId(scopeId)||!validId(selectedId)){clear();return;}
    const selectedTab=TABS.includes(tab)?tab:"Activity";
    let unchanged=written?.scopeId===scopeId&&written.selectedId===selectedId&&written.tab===selectedTab;
    if(unchanged)for(const name of TABS)if(written.scroll[name]!==scrollValue(scroll[name])){unchanged=false;break;}
    if(unchanged)return;
    const value={scopeId,selectedId,tab:selectedTab,scroll:Object.fromEntries(TABS.map(name=>[name,scrollValue(scroll[name])]))};
    // Changed positions stay synchronous: native X can destroy the renderer
    // before pagehide/unmount or a trailing debounce gets a chance to flush.
    try{storage.setItem(KEY,JSON.stringify(value));written=value;}catch{written=null;}
  }
  return {read,write,clear};
}
