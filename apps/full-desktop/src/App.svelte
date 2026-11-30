<script lang="ts">
  import {onMount} from "svelte";
  import {createPresentationModel,jobLabel} from "./model.mjs";
  import {createTransport} from "./transport.ts";
  let model=$state.raw<ReturnType<typeof createPresentationModel>|null>(null);
  let view=$state<ReturnType<typeof createPresentationModel>["state"]>({connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false,after:"",pages:[],busy:false,actionError:null,actionNotice:null,output:null,outputLoading:false});
  let fixture=$state(false),showDetail=$state(true),showCreate=$state(false),showWorkspace=$state(false),search=$state("");
  let title=$state(""),project=$state(""),kind=$state("git"),mode=$state("isolated"),repoPath=$state(""),sharedPath=$state(""),baseRef=$state(""),artifactRoot=$state("");
  let chosenJob=$state("");
  let selected=$derived(view.snapshot?.detail?.taskSessionId===view.selectedId?view.snapshot.detail:view.snapshot?.sessions.find(s=>s.taskSessionId===view.selectedId));
  let detailReady=$derived(!view.snapshot?.scopeId||view.snapshot?.detail?.taskSessionId===view.selectedId);
  let job=$derived(selected?.jobs?.find(j=>j.jobId===chosenJob)??selected?.job);
  let visibleSessions=$derived((view.snapshot?.sessions??[]).filter(s=>(s.title+" "+s.project).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())));
  let refreshTimer:ReturnType<typeof setTimeout>|undefined,refreshPending=false;
  const requestKeys=new Map<string,{fingerprint:string,key:string}>();
  function requestKey(action:string,input:unknown){
    const fingerprint=JSON.stringify(input),previous=requestKeys.get(action);
    if(previous?.fingerprint===fingerprint)return previous.key;
    const key=crypto.randomUUID();requestKeys.set(action,{fingerprint,key});return key;
  }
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
            if(view.selectedId&&!next.selectedId&&next.snapshot?.selectedUnavailable){
              chosenJob="";showWorkspace=false;repoPath="";sharedPath="";baseRef="";artifactRoot="";
              requestKeys.delete("session.resume");requestKeys.delete("session.new-attempt");
            }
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
  function select(id:string){model?.select(id);chosenJob="";showDetail=true;showWorkspace=false;void model?.refresh();}
  async function createSession(event:SubmitEvent){
    event.preventDefault();const input={title:title.trim(),...(project.trim()?{projectKey:project.trim()}:{})};
    const result=await model?.act("session.create",{...input,idempotencyKey:requestKey("session.create",input)});
    if(result?.acknowledged){requestKeys.delete("session.create");if(view.selectedId===result.session?.taskSessionId){showCreate=false;title="";showWorkspace=true;showDetail=true;}}
  }
  async function sessionAction(action:"session.resume"|"session.new-attempt"){
    if(!selected)return;const input={taskSessionId:selected.taskSessionId};
    const result=await model?.act(action,{...input,idempotencyKey:requestKey(action,input)});
    if(result?.acknowledged){requestKeys.delete(action);if(view.selectedId===result.session?.taskSessionId){chosenJob="";showWorkspace=action==="session.new-attempt";showDetail=true;}}
  }
  async function bindWorkspace(event:SubmitEvent){
    event.preventDefault();if(!selected)return;
    const input={taskSessionId:selected.taskSessionId,kind,...(kind==="git"?{mode,repoPath:repoPath.trim(),...(mode==="shared"?{sharedPath:sharedPath.trim()}:{}),...(mode==="isolated"&&baseRef.trim()?{baseRef:baseRef.trim()}:{})}:kind==="artifact"?{mode:"isolated",artifactRoot:artifactRoot.trim()}:{mode:"none"})};
    const result=await model?.act("workspace.ensure",input);
    if(result&&view.selectedId===input.taskSessionId)showWorkspace=false;
  }
  function pickTab(tab:string){model?.setTab(tab);if(tab==="Output"&&job&&available("job.output"))void model?.loadOutput(job.jobId,{reset:true});}
</script>
<main>
  <header>
    <div><strong>Relay Full</strong><small>Local companion {fixture?"· fixture":""}</small></div>
    <button onclick={()=>model?.refresh()} disabled={view.loading||view.busy||!model} aria-label="Refresh host snapshot">{view.loading?"Refreshing…":"Refresh"}</button>
  </header>
  <div class="connection" class:offline={view.connection!=="connected"} role="status"><span class="dot"></span>{view.connection==="connected"?"Host connected":view.connection==="connecting"?"Connecting":view.connection==="denied"?"Access unavailable · data cleared":"Disconnected · stale data"}</div>
  {#if view.error}<p class="error" role="alert">{view.error}</p>{/if}
  {#if view.gap}<p class="error" role="status">Event gap detected · refreshing snapshot.</p>{/if}
  {#if view.actionError}<p class="error" role="alert">{view.actionError}</p>{/if}
  {#if view.actionNotice}<p class="notice" role="status">{view.actionNotice}</p>{/if}
  <div class="content">
  <section class="sessions" aria-label="Sessions" aria-busy={view.loading}>
    <div class="section-heading"><h2>Sessions</h2><button class="compact" aria-expanded={showCreate} onclick={()=>{showCreate=!showCreate;}} disabled={!available("session.create")} title={available("session.create")?"Create a session":reason("session.create")}>New</button></div>
    {#if showCreate}
      <form onsubmit={createSession} class="form">
        <label>Task title<input required maxlength="200" bind:value={title} placeholder="What are you working on?" /></label>
        <label>Project<input maxlength="128" bind:value={project} placeholder="Optional project key" /></label>
        <div class="actions"><button type="submit" disabled={!available("session.create")||!title.trim()}>{view.busy?"Saving…":"Create session"}</button><button type="button" onclick={()=>{showCreate=false;}}>Dismiss</button></div>
      </form>
    {/if}
    <label class="search">Find on this page<input type="search" maxlength="200" bind:value={search} placeholder="Task or project" /></label>
    <div class="session-list">
      {#each visibleSessions as session (session.taskSessionId)}
        <button class="session" class:active={view.selectedId===session.taskSessionId} aria-pressed={view.selectedId===session.taskSessionId} onclick={()=>select(session.taskSessionId)}>
          <span>[{taskHint(session.taskSessionId)}] {session.title}</span><small>{session.project||"No project"} · {session.status}</small>
        </button>
      {:else}<p class="muted">{search?"No matches on this page.":view.snapshot?"No sessions available.":"Loading sessions…"}</p>{/each}
    </div>
    {#if view.snapshot?.next||view.pages.length}<div class="pagination"><button disabled={!view.pages.length||view.loading} onclick={()=>model?.previousPage()}>Previous</button><small>Page {view.pages.length+1}</small><button disabled={!view.snapshot?.next||view.loading} onclick={()=>model?.nextPage()}>Next</button></div>{/if}
  </section>
  <section class="detail" aria-label="Session details" aria-busy={view.loading}>
    {#if selected}
      <div class="section-heading"><h2>{selected.title}</h2><button class="compact" onclick={()=>{showDetail=!showDetail;}} aria-expanded={showDetail}>{showDetail?"Hide":"Details"}</button></div>
      <small class="code">Task ID: {selected.taskSessionId}</small>
      <small>{selected.project||"No project"} · {selected.status}</small>
      <div class="actions">
        <button disabled={!available("session.resume")} title={reason("session.resume")} onclick={()=>sessionAction("session.resume")}>Resume</button>
        <button disabled={!available("session.new-attempt")} title={reason("session.new-attempt")} onclick={()=>sessionAction("session.new-attempt")}>New attempt</button>
        <button onclick={()=>{model?.clearSelection();showWorkspace=false;void model?.refresh();}}>Clear</button>
      </div>
      {#if !detailReady}<p class="muted" role="status">Loading this session’s detail…</p>{:else}
        <div class="workspace">
          <small>Workspace: {selected.workspace?`${selected.workspace.kind??"workspace"} · ${selected.workspace.mode}`:"Unassigned"} · {selected.workspace?.state??"Not bound"}</small>
          {#if selected.workspace?.label}<small class="code">{selected.workspace.label}</small>{/if}
          {#if !selected.workspace||selected.workspace.state==="failed"}<button class="compact" disabled={!available("workspace.ensure")} title={reason("workspace.ensure")} aria-expanded={showWorkspace} onclick={()=>{showWorkspace=!showWorkspace;}}>Set workspace</button>{/if}
        </div>
        {#if showWorkspace&&(!selected.workspace||selected.workspace.state==="failed")}
          <form class="form" onsubmit={bindWorkspace}>
            <label>Task kind<select bind:value={kind}><option value="git">Code / Git</option><option value="research">Research</option><option value="desktop">Desktop task</option><option value="read-only">Read-only task</option><option value="artifact">Artifact task</option></select></label>
            {#if kind==="git"}
              <label>Workspace mode<select bind:value={mode}><option value="isolated">Isolated worktree</option><option value="main">Main checkout</option><option value="shared">Shared checkout</option></select></label>
              <label>Repository path<input required maxlength="512" bind:value={repoPath} placeholder="Absolute local repository path" /></label>
              {#if mode==="shared"}<label>Shared checkout path<input required maxlength="512" bind:value={sharedPath} /></label>{/if}
              {#if mode==="isolated"}<label>Base ref<input maxlength="256" bind:value={baseRef} placeholder="Default repository HEAD" /></label>{/if}
              <small>{mode==="isolated"?"A dedicated worktree keeps this task’s edits separate.":mode==="main"?"This session will use your main checkout.":"Sessions using this checkout share their file changes."}</small>
              {#if mode==="isolated"&&!view.snapshot?.terminalEnabled}<small class="error">Creating a worktree requires local terminal permission.</small>{/if}
            {:else if kind==="artifact"}
              <label>Artifact directory<input required maxlength="512" bind:value={artifactRoot} placeholder="Absolute existing local directory" /></label>
              <small>The host creates a separate artifact folder for this task. Git and terminal permission are not required.</small>
            {:else}<small>This task does not need a Git worktree.</small>{/if}
            <div class="actions"><button type="submit" disabled={!available("workspace.ensure")||(kind==="git"&&mode==="isolated"&&!view.snapshot?.terminalEnabled)}>{view.busy?"Saving…":"Use workspace"}</button><button type="button" onclick={()=>{showWorkspace=false;}}>Dismiss</button></div>
          </form>
        {/if}
        {#each selected.blockers??[] as blocker}<p class="error">{blocker}</p>{/each}
        {#if job}
          {#if (selected.jobs?.length??0)>1}<label class="job-picker">Job<select bind:value={chosenJob} onchange={()=>{if(view.tab==="Output"&&job)void model?.loadOutput(job.jobId,{reset:true});}}><option value="">Current job</option>{#each selected.jobs as item}<option value={item.jobId}>{item.jobId} · {jobLabel(item)}</option>{/each}</select></label>{/if}
          <div class="job"><span>{jobLabel(job)}</span>{#if ["accepted","running"].includes(job.state)}<button class="compact" disabled={!available("job.cancel")} title={reason("job.cancel")} onclick={()=>model?.act("job.cancel",{taskSessionId:selected.taskSessionId,jobId:job.jobId})}>Request cancel</button>{/if}</div>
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
    {:else}<p class="muted">Choose a session to inspect or resume. New tasks stay unassigned until you choose a workspace.</p>{/if}
  </section>
  </div>
  <footer>{fixture?"Fixture mode · no actual job":"Closing this window leaves Core and its jobs running."}</footer>
</main>
<style>
  :global(*){box-sizing:border-box}
  :global(body){margin:0;background:#151619;color:#e8e9ec;font:13px system-ui,sans-serif}
  main{display:flex;flex-direction:column;height:100dvh;min-width:0;padding:12px;gap:8px}
  header,.section-heading,.job,.pagination{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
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
  .form{display:flex;flex-direction:column;gap:8px;padding:9px;border:1px solid #414650;border-radius:6px}
  .actions{display:flex;flex-wrap:wrap;gap:5px}.actions button{font-size:11px}
  .workspace{display:flex;flex-direction:column;gap:4px}
  .workspace button{align-self:flex-start}
  nav{display:flex;gap:4px}nav button{flex:1;min-width:0;padding:6px 2px;font-size:11px}nav .chosen{background:#343b4c;border-color:#8293bc}
  .scroll{overflow:auto;min-height:55px;flex:1}
  .entry{padding:7px 0;border-bottom:1px solid #30333b;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
  .code,pre{font:11px ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  pre{margin:0 0 8px}footer{font-size:10px;color:#b1b7c2;overflow-wrap:anywhere}
  .search{gap:3px}.search input{padding:5px 7px}.pagination button{font-size:11px;padding:4px 8px}
  @media(min-width:760px){.content{flex-direction:row}.sessions{width:240px;max-height:none;align-self:stretch}.session-list{max-height:none;flex:1}.detail{flex:1;min-width:0;height:100%}}
</style>
