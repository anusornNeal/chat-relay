<script lang="ts">
  import {onMount} from "svelte";
  import {createPresentationModel,jobLabel} from "./model.mjs";
  import {createTransport} from "./transport.ts";
  let model=$state.raw<ReturnType<typeof createPresentationModel>|null>(null);
  let view=$state<ReturnType<typeof createPresentationModel>["state"]>({connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false,after:"",pages:[],busy:false,actionError:null,actionNotice:null,output:null,outputLoading:false});
  let fixture=$state(false),showDetail=$state(true),showSessions=$state(false),search=$state("");
  let chosenJob=$state("");
  let selected=$derived(view.snapshot?.detail?.taskSessionId===view.selectedId?view.snapshot.detail:view.snapshot?.sessions.find(s=>s.taskSessionId===view.selectedId));
  let detailReady=$derived(!view.snapshot?.scopeId||view.snapshot?.detail?.taskSessionId===view.selectedId);
  let job=$derived(selected?.jobs?.find(j=>j.jobId===chosenJob)??selected?.job);
  let visibleSessions=$derived((view.snapshot?.sessions??[]).filter(s=>(s.title+" "+s.project).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())));
  let refreshTimer:ReturnType<typeof setTimeout>|undefined,refreshPending=false;
  function shortTaskHint(id:string){
    if(id.length<=8)return id;
    let hash=0x811c9dc5;
    for(let index=0;index<id.length;index++)hash=Math.imul(hash^id.charCodeAt(index),0x01000193);
    return "…"+id.slice(-8)+"·"+(hash>>>0).toString(16).padStart(8,"0");
  }
  function taskHint(id:string){
    const hint=shortTaskHint(id);
    return (view.snapshot?.sessions??[]).some(s=>s.taskSessionId!==id&&shortTaskHint(s.taskSessionId)===hint)?id:hint;
  }
  function available(action:string){return view.connection==="connected"&&view.snapshot?.commands?.[action]?.available===true&&!view.busy;}
  function reason(action:string){return view.snapshot?.commands?.[action]?.reason??"Unavailable from this host";}
  function scheduleRefresh(){
    refreshPending=true;
    if(view.loading||view.busy||refreshTimer!==undefined)return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=undefined;
      if(view.loading||view.busy)return;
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
        model=createPresentationModel({snapshot:transport.snapshot,command:transport.command,
          restoreSelection:scope=>localStorage.getItem("relay-full-selection:"+scope),
          rememberSelection:(scope,id)=>{const key="relay-full-selection:"+scope;if(id)localStorage.setItem(key,id);else localStorage.removeItem(key);},
          notify:next=>{
            if(view.selectedId!==next.selectedId||next.snapshot?.sessionAccess==="unavailable"||next.connection==="denied")chosenJob="";
            if(next.selectedId&&next.selectedId!==view.selectedId)showSessions=true;
            if(next.loading){refreshPending=false;clearTimeout(refreshTimer);refreshTimer=undefined;}
            view=next;if(refreshPending&&!next.loading&&!next.busy)scheduleRefresh();
          }});
        try{
          const stop=await transport.subscribe(message=>{
            if(active&&model?.events(message)){
              // The model owns the coalesced follow-up of a physical flight.
              // Debounce only idle events, never compete for its sole permit.
              if(view.loading||view.busy){refreshPending=false;clearTimeout(refreshTimer);refreshTimer=undefined;}
              else scheduleRefresh();
            }
          },()=>model?.disconnected(),()=>{if(active)scheduleRefresh();});
          if(!active){stop();return;}unsubscribe=stop;
        }catch{/* Manual refresh remains available with a visible state. */}
        if(active)await model.refresh();
      }catch{if(active)view={...view,connection:"disconnected",error:"Presentation transport unavailable."};}
    })();
    return ()=>{active=false;clearTimeout(refreshTimer);unsubscribe?.();model?.dispose();};
  });
  function select(id:string){model?.select(id);chosenJob="";showDetail=true;showSessions=true;void model?.refresh();}
  function pickTab(tab:string){model?.setTab(tab);if(tab==="Output"&&job&&available("job.output"))void model?.loadOutput(job.jobId,{reset:true});}
</script>
<main>
  <header>
    <div><strong>Relay Full</strong><small>Local agent monitor {fixture?"· fixture":""}</small></div>
    <div class="header-actions"><button onclick={()=>model?.refresh()} disabled={view.loading||view.busy||!model} aria-label="Refresh host snapshot">{view.loading?"Refreshing…":"Refresh"}</button><button disabled={!available("agent.quit")} onclick={()=>{if(confirm("Stop Chat Relay? Active jobs may be interrupted."))void model?.act("agent.quit",{confirmed:true});}}>Quit agent</button></div>
  </header>
  <div class="connection" class:offline={view.connection!=="connected"} role="status"><span class="dot"></span>{view.connection==="connected"?"Host connected":view.connection==="connecting"?"Connecting":view.connection==="denied"?"Access unavailable · data cleared":"Disconnected · stale data"}</div>
  {#if view.snapshot?.sessionAccess==="unavailable"}<p class="error">Session access unavailable. Private task data cleared.</p>{/if}
  {#if view.snapshot?.monitor}
    <small>Relay: {view.snapshot.monitor.connection} · {view.snapshot.monitor.agentName} · {view.snapshot.monitor.active} active · {view.snapshot.monitor.calls} calls · {view.snapshot.monitor.errors} errors</small>
  {/if}
  {#if view.error}<p class="error" role="alert">{view.error}</p>{/if}
  {#if view.gap}<p class="error" role="status">Event gap detected · refreshing snapshot.</p>{/if}
  {#if view.actionError}<p class="error" role="alert">{view.actionError}</p>{/if}
  {#if view.actionNotice}<p class="notice" role="status">{view.actionNotice}</p>{/if}
  <nav aria-label="Monitor views"><button class:chosen={!showSessions} onclick={()=>{showSessions=false;model?.clearSelection();void model?.refresh();}}>Live Activity</button><button class:chosen={showSessions} onclick={()=>{showSessions=true;}}>Sessions</button></nav>
  <div class="content">
  {#if showSessions}<section class="sessions" aria-label="Sessions" aria-busy={view.loading}>
    <div class="section-heading"><h2>Sessions</h2><small>Managed by ChatGPT</small></div>
    <label class="search">Find on this page<input type="search" maxlength="200" bind:value={search} placeholder="Task or project" /></label>
    <div class="session-list">
      {#each visibleSessions as session (session.taskSessionId)}
        <button class="session" class:active={view.selectedId===session.taskSessionId} aria-pressed={view.selectedId===session.taskSessionId} onclick={()=>select(session.taskSessionId)}>
          <span>[{taskHint(session.taskSessionId)}] {session.title}</span><small>{session.project||"No project"} · {session.status}</small>
        </button>
      {:else}<p class="muted">{search?"No matches on this page.":view.snapshot?"No sessions available.":"Loading sessions…"}</p>{/each}
    </div>
    {#if view.snapshot?.next||view.pages.length}<div class="pagination"><button disabled={!view.pages.length||view.loading} onclick={()=>model?.previousPage()}>Previous</button><small>Page {view.pages.length+1}</small><button disabled={!view.snapshot?.next||view.loading} onclick={()=>model?.nextPage()}>Next</button></div>{/if}
  </section>{/if}
  <section class="detail" aria-label="Session details" aria-busy={view.loading}>
    {#if selected}
      <div class="section-heading"><h2>{selected.title}</h2><button class="compact" onclick={()=>{showDetail=!showDetail;}} aria-expanded={showDetail}>{showDetail?"Hide":"Details"}</button></div>
      <small class="code">Task ID: {selected.taskSessionId}</small>
      <small>{selected.project||"No project"} · {selected.status}</small>
      <button class="compact" onclick={()=>{showSessions=false;model?.clearSelection();void model?.refresh();}}>Overview</button>
      {#if !detailReady}<p class="muted" role="status">Loading this session’s detail…</p>{:else}
        <div class="workspace">
          <small>Workspace: {selected.workspace?`${selected.workspace.kind??"workspace"} · ${selected.workspace.mode}`:"Unassigned"} · {selected.workspace?.state??"Not bound"}</small>
          {#if selected.workspace?.label}<small class="code">{selected.workspace.label}</small>{/if}
        </div>
        {#each selected.blockers??[] as blocker}<p class="error">{blocker}</p>{/each}
        {#if job}
          {#if (selected.jobs?.length??0)>1}<label class="job-picker">Job<select bind:value={chosenJob} onchange={()=>{if(view.tab==="Output"&&job)void model?.loadOutput(job.jobId,{reset:true});}}><option value="">Current job</option>{#each selected.jobs as item}<option value={item.jobId}>{item.jobId} · {jobLabel(item)}</option>{/each}</select></label>{/if}
          <div class="job"><span>{jobLabel(job)}</span></div>
        {:else}<small>No job reported</small>{/if}
        {#if showDetail}
          <nav aria-label="Session views">{#each ["Activity","Changes","Output","Evidence"] as tab}<button aria-pressed={view.tab===tab} class:chosen={view.tab===tab} onclick={()=>pickTab(tab)}>{tab}</button>{/each}</nav>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (This named scroll region must be focusable for keyboard scrolling.) -->
          <div class="scroll" tabindex="0" role="region" aria-label={view.tab+" details"}>
            {#if view.tab==="Activity"}
              {#if selected.summary}<p class="summary">{selected.summary}</p>{/if}
              {#each selected.activity as event (event.requestId)}<div class="entry"><small>{event.at}</small><span>{event.action||event.type}{event.ok===false?" · failed":""}</span></div>{:else}<p class="muted">No recent local activity retained.</p>{/each}
              <small>{view.snapshot?.activityRetention||"Activity is a bounded projection."}</small>
            {:else if view.tab==="Changes"}
              {#each selected.changes as file}<div class="entry code">{file}</div>{:else}<p class="muted">No changed files declared in the checkpoint.</p>{/each}
              <small>Checkpoint paths · index freshness {selected.indexState}. This view does not infer a clean worktree.</small>
            {:else if view.tab==="Evidence"}
              {#each selected.evidence??[] as evidence}<div class="entry"><span>{evidence.checkId} · recorded {evidence.outcome}</span><small>{evidence.kind} · {evidence.observedAt}</small></div>{:else}<p class="muted">No recorded evidence.</p>{/each}
              <small>Recorded outcomes are historical. Current input freshness is assessed separately.</small>
            {:else}
              {#if view.output?.jobId===job?.jobId}
                {#if view.output.unavailable}<p class="muted">Output is no longer retained by this Core process.</p>{:else}<pre>{view.output.text||"No output yet."}</pre>{/if}
                {#if view.output.truncated}<small class="error">Output has a retention or display gap.</small>{/if}
              {:else if selected.output}<pre>{selected.output.text}</pre>{:else}<p class="muted">Select a job to read retained output.</p>{/if}
              {#if job}<button disabled={!available("job.output")||view.outputLoading} title={reason("job.output")} onclick={()=>model?.loadOutput(job.jobId)}>{view.outputLoading?"Reading…":view.output?.hasMore?"Read next output":"Refresh output"}</button>{/if}
              <small>Output is bounded; common credential patterns are redacted.</small>
            {/if}
            {#if selected.detailPartial}<small class="error">Some detail is omitted by the bounded projection.</small>{/if}
            {#if selected.historyGap}<small class="error">Session history has a retention gap; the current snapshot does not reconstruct missing events.</small>{/if}
          </div>
        {/if}
      {/if}
    {:else if view.selectedId}<p class="muted">The selected session is unavailable or loading.</p><button onclick={()=>{model?.clearSelection();void model?.refresh();}}>Clear selection</button>
    {:else}
      <div class="section-heading"><h2>Live Activity</h2><small>Latest first</small></div>
      {#each [...(view.snapshot?.monitor?.activity??[])].reverse() as event}
        <div class="entry" class:error={event.ok===false}><small>{event.time||event.at} · {event.project||"General"}{event.durationMs!==null?` · ${event.durationMs} ms`:""}</small><span>{event.icon} {event.operation||event.action}{event.status==="running"?" · Running":event.ok===false?" · Failed":""}</span></div>
      {:else}<p class="muted">No tool activity yet.</p>{/each}
      <small>Local monitoring only. Create and manage tasks in ChatGPT.</small>
    {/if}
  </section>
  </div>
  <footer>{fixture?"Fixture mode · no actual job":"Closing this window leaves Core and its jobs running."}</footer>
</main>
<style>
  :global(*){box-sizing:border-box}
  :global(body){margin:0;background:#151619;color:#e8e9ec;font:13px system-ui,sans-serif}
  main{display:flex;flex-direction:column;height:100dvh;min-width:0;padding:12px;gap:8px}
  header,.section-heading,.job,.pagination{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
  .header-actions{display:flex;gap:6px;flex-shrink:0}
  header strong{font-size:18px;display:block}small{display:block;color:#b1b7c2;font-size:11px;overflow-wrap:anywhere}
  button,input,select{font:inherit;border:1px solid #414650;border-radius:6px;color:inherit}
  button{background:#23252a;padding:7px 10px;cursor:pointer}
  button:focus-visible,input:focus-visible,select:focus-visible,.scroll:focus-visible{outline:2px solid #a6c4ff;outline-offset:2px}
  button:disabled{opacity:.55;cursor:default}button.compact{padding:4px 7px;font-size:11px}
  input,select{width:100%;min-width:0;background:#1b1d22;padding:7px}
  label{display:flex;flex-direction:column;gap:4px;color:#c3c8d1;font-size:11px}
  .connection{display:flex;align-items:center;gap:7px;color:#a7cbb6;font-size:12px}
  .dot{width:7px;height:7px;border-radius:50%;background:#79b99a;flex-shrink:0}
  .offline,.error{color:#edbc8a}.offline .dot{background:#d6a36a}
  .error,.muted,.notice,.summary{margin:0;font-size:12px;overflow-wrap:anywhere}
  .notice{color:#acd5ba}.muted{color:#b1b7c2}
  .content{display:flex;flex-direction:column;gap:8px;flex:1;min-height:0}
  .sessions{display:flex;flex-direction:column;gap:6px;max-height:42%;min-height:85px;overflow:auto;padding:2px;flex-shrink:0}
  .session-list{display:flex;flex-direction:column;gap:5px;overflow:auto;min-height:0;max-height:220px}
  h2{font-size:13px;font-weight:600;margin:0;overflow-wrap:anywhere;min-width:0}
  .session{text-align:left;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere;flex-shrink:0}
  .session.active{border-color:#839bc9;background:#292f3b}
  .detail{min-height:0;flex:1;display:flex;flex-direction:column;border:1px solid #363a43;border-radius:8px;padding:10px;gap:8px;overflow:auto}
  .detail>*{flex-shrink:0}.detail>.scroll{flex-shrink:1}
  .job{font-size:12px;color:#d1d9e6;overflow-wrap:anywhere}.job-picker{margin:0}
  .workspace{display:flex;flex-direction:column;gap:4px}
  nav{display:flex;gap:4px}nav button{flex:1;min-width:0;padding:6px 2px;font-size:11px}nav .chosen{background:#343b4c;border-color:#8293bc}
  .scroll{overflow:auto;min-height:55px;flex:1}
  .entry{padding:7px 0;border-bottom:1px solid #30333b;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
  .code,pre{font:11px ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  pre{margin:0 0 8px}footer{font-size:10px;color:#b1b7c2;overflow-wrap:anywhere}
  .search{gap:3px}.search input{padding:5px 7px}.pagination button{font-size:11px;padding:4px 8px}
  @media(min-width:760px){.content{flex-direction:row}.sessions{width:240px;max-height:none;align-self:stretch}.session-list{max-height:none;flex:1}.detail{flex:1;min-width:0;height:100%}}
</style>
