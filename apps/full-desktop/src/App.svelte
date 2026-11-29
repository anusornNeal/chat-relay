<script lang="ts">
  import {onMount} from "svelte";
  import {createPresentationModel,jobLabel} from "./model.mjs";
  import {createTransport} from "./transport.ts";
  let model=$state.raw<ReturnType<typeof createPresentationModel>|null>(null);
  let view=$state<ReturnType<typeof createPresentationModel>["state"]>({connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false});
  let fixture=$state(false);
  let showDetail=$state(false);
  let selected=$derived(view.snapshot?.sessions.find(s=>s.taskSessionId===view.selectedId));
  let refreshTimer:ReturnType<typeof setTimeout>|undefined;
  let refreshPending=false;
  function scheduleRefresh(){
    refreshPending=true;
    if(view.loading||refreshTimer!==undefined)return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=undefined;
      if(view.loading)return;
      refreshPending=false;void model?.refresh();
    },150);
  }
  onMount(()=>{
    let active=true,unsubscribe:(()=>void)|undefined;
    void(async()=>{
      try{
        const transport=await createTransport(new URLSearchParams(location.search).get("fixture")==="1");
        if(!active)return;
        fixture=transport.fixture;
        model=createPresentationModel({snapshot:transport.snapshot,notify:next=>{view=next;if(refreshPending&&!next.loading)scheduleRefresh();}});
        // Subscribe before initial refresh. Events trigger a bounded coalesced
        // snapshot reload rather than being mistaken for authoritative job state.
        try{
          const stop=await transport.subscribe(message=>{
            if(!active||!model?.events(message))return;
            scheduleRefresh();
          },()=>model?.disconnected());
          if(!active){stop();return;}unsubscribe=stop;
        }catch{/* Explicit refresh remains usable if subscription unavailable. */}
        if(active)await model.refresh();
      }catch{if(active)view={...view,connection:"disconnected",error:"Presentation transport unavailable."};}
    })();
    return ()=>{active=false;clearTimeout(refreshTimer);unsubscribe?.();model?.dispose();};
  });
  function select(id:string){model?.select(id);showDetail=true;}
</script>
<main>
  <header>
    <div><strong>Relay Full</strong><small>Local companion {fixture?"· fixture":""}</small></div>
    <button onclick={()=>model?.refresh()} disabled={view.loading||!model} aria-label="Refresh host snapshot">{view.loading?"Refreshing…":"Refresh"}</button>
  </header>
  <div class="connection" class:offline={view.connection!=="connected"} role="status"><span class="dot"></span>{view.connection==="connected"?"Host connected":view.connection==="connecting"?"Connecting":"Disconnected · stale data"}</div>
  {#if view.error}<p class="error" role="alert">{view.error}</p>{/if}
  {#if view.gap}<p class="error">Event gap detected · refreshing snapshot.</p>{/if}
  <section class="sessions" aria-label="Sessions">
    <div class="section-heading"><h2>Sessions</h2><small>{view.snapshot?.sessions.length??0}{view.snapshot?.partial?"+":""}</small></div>
    {#each view.snapshot?.sessions??[] as session (session.taskSessionId)}
      <button class="session" class:active={view.selectedId===session.taskSessionId} aria-pressed={view.selectedId===session.taskSessionId} onclick={()=>select(session.taskSessionId)}>
        <span>{session.title}</span><small>{session.project} · {session.status}</small>
      </button>
    {:else}<p class="muted">{view.snapshot?"No sessions available.":"No host snapshot yet."}</p>{/each}
    {#if view.snapshot?.partial}<small>Host returned a bounded session list.</small>{/if}
  </section>
  <section class="detail" aria-label="Session details">
    {#if selected}
      <div class="section-heading"><h2>{selected.title}</h2><button onclick={()=>{showDetail=!showDetail;}} aria-expanded={showDetail}>{showDetail?"Hide":"Details"}</button></div>
      <small>Workspace: {selected.workspace?.mode??"Unknown"} · {selected.workspace?.state??"Unknown"}</small>
      {#if selected.workspace?.label}<small class="code">{selected.workspace.label}</small>{/if}
      {#if selected.job}<div class="job">{jobLabel(selected.job)}</div>{:else}<small>No job reported</small>{/if}
      {#if showDetail}
        <nav aria-label="Session views">{#each ["Activity","Changes","Output"] as tab}<button aria-pressed={view.tab===tab} class:chosen={view.tab===tab} onclick={()=>model?.setTab(tab)}>{tab}</button>{/each}</nav>
        <div class="scroll">
          {#if view.tab==="Activity"}
            {#each selected.activity as event}<div class="entry"><small>{event.at}</small><span>{event.action||event.type}{event.ok===false?" · failed":""}</span></div>{:else}<p class="muted">No activity reported.</p>{/each}
          {:else if view.tab==="Changes"}
            {#each selected.changes as file}<div class="entry code">{file}</div>{:else}<p class="muted">No changes reported.</p>{/each}
          {:else}
            {#if selected.output}<pre>{selected.output.text}</pre>{#if selected.output.truncated}<small>Output is truncated by the host or display limit.</small>{/if}{:else}<p class="muted">Output unavailable from this host.</p>{/if}
          {/if}
          {#if selected.detailPartial}<small>Some detail is omitted by the bounded projection.</small>{/if}
        </div>
      {/if}
    {:else}<p class="muted">Select a session to inspect its activity, workspace and job.</p>{/if}
  </section>
  <footer>{fixture?"Fixture mode · no actual job":"Read-only · job controls require an authorized host"}</footer>
</main>
<style>
  :global(*){box-sizing:border-box}
  :global(body){margin:0;background:#151619;color:#e8e9ec;font:13px system-ui,sans-serif}
  main{display:flex;flex-direction:column;height:100dvh;min-width:0;padding:12px;gap:10px}
  header,.section-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
  header strong{font-size:18px;display:block}small{display:block;color:#a6adb8;font-size:11px;overflow-wrap:anywhere}
  button{background:#23252a;border:1px solid #414650;color:inherit;padding:7px 10px;border-radius:6px;cursor:pointer;font:inherit}
  button:focus-visible{outline:2px solid #a6c4ff;outline-offset:2px}button:disabled{opacity:.55;cursor:default}
  .connection{display:flex;align-items:center;gap:7px;color:#a7cbb6;font-size:12px}
  .dot{width:7px;height:7px;border-radius:50%;background:#79b99a;flex-shrink:0}
  .offline,.error{color:#e6b47c}.offline .dot{background:#d6a36a}
  .error,.muted{margin:0;font-size:12px;overflow-wrap:anywhere}
  .muted{color:#a6adb8}
  .sessions{display:flex;flex-direction:column;gap:5px;max-height:35%;min-height:70px;overflow:auto;padding:2px}
  h2{font-size:13px;font-weight:600;margin:0;overflow-wrap:anywhere;min-width:0}
  .session{text-align:left;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere;flex-shrink:0}
  .session.active{border-color:#839bc9;background:#292f3b}
  .detail{min-height:0;flex:1;display:flex;flex-direction:column;border:1px solid #363a43;border-radius:8px;padding:10px;gap:8px;overflow:auto}
  .job{font-size:12px;color:#d1d9e6;overflow-wrap:anywhere}
  nav{display:flex;gap:4px}nav button{flex:1;min-width:0;padding:6px 2px}nav .chosen{background:#343b4c;border-color:#8293bc}
  .scroll{overflow:auto;min-height:48px;flex:1}
  .entry{padding:7px 0;border-bottom:1px solid #30333b;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
  .code,pre{font:11px ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  pre{margin:0}footer{font-size:10px;color:#a6adb8;overflow-wrap:anywhere}
</style>
