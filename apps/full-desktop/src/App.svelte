<script lang="ts">
  import {onMount,tick} from "svelte";
  import {createPresentationModel,jobLabel} from "./model.mjs";
  import {createTransport} from "./transport.ts";
  import {activityRows,activityView,connectionView,diffLines,durationLabel,fileStatusCode,fileStatusLabel,filterActivityRows,resetTimeFormatter,sessionLabel,statusTone,timeLabel,verificationLabel} from "./format.mjs";
  import {createViewStateStore,TABS} from "./view-state.mjs";
  import Icon from "./Icon.svelte";
  import "./theme.css";
  type EventRow={requestId?:string;at?:string;time?:string;action?:string;type?:string;operation?:string;path?:string;project?:string;ok?:boolean|null;status?:string;durationMs?:number|null};
  let model=$state.raw<ReturnType<typeof createPresentationModel>|null>(null);
  // The model replaces immutable projections; deep proxies add no mutation tracking value.
  let view=$state.raw<ReturnType<typeof createPresentationModel>["state"]>({connection:"connecting",snapshot:null,selectedId:null,tab:"Activity",error:null,loading:false,gap:false,after:"",pages:[],busy:false,actionError:null,actionNotice:null,output:null,outputLoading:false,changes:null,diff:null,changesLoading:false,diffLoading:false});
  let fixture=$state(false),showSessions=$state(false),showSearch=$state(false),showSessionSearch=$state(false),showMenu=$state(false);
  let query=$state(""),sessionQuery=$state(""),issuesOnly=$state(false),chosenJob=$state("");
  let inspector=$state<"session"|"event"|"agent"|"evidence"|null>(null),selectedEvent=$state.raw<EventRow|null>(null),selectedEvidence=$state.raw<{evidenceId:string;checkId:string;kind:string;outcome:string;observedAt:string}|null>(null);
  let expandedPath=$state(""),changesOpened=false,outputRequested="";
  let copied=$state(""),quitOpen=$state(false),quitDialog=$state<HTMLDialogElement|undefined>(),quitCancel=$state<HTMLButtonElement|undefined>();
  let scrollRegion=$state<HTMLElement|undefined>(),searchInput=$state<HTMLInputElement|undefined>(),sessionInput=$state<HTMLInputElement|undefined>();
  let pendingScrollRestore=$state(false),scrollOffsets:Record<string,number>={},viewGeneration=0;
  let store:ReturnType<typeof createViewStateStore>|undefined,restoredSelection:string|null=null,restoredScope:string|null=null;
  let refreshTimer:ReturnType<typeof setTimeout>|undefined,refreshPending=false,active=false;
  let inspectorInvoker:HTMLElement|null=null;
  const selected=$derived(view.snapshot?.detail?.taskSessionId===view.selectedId?view.snapshot.detail:view.snapshot?.sessions.find(s=>s.taskSessionId===view.selectedId));
  const detailReady=$derived(!view.snapshot?.scopeId||view.snapshot?.detail?.taskSessionId===view.selectedId);
  const job=$derived(selected?.jobs?.find(j=>j.jobId===chosenJob)??selected?.job);
  const sessionNeedle=$derived(sessionQuery.trim().toLocaleLowerCase());
  const visibleSessions=$derived(sessionNeedle?(view.snapshot?.sessions??[]).filter(s=>(s.title+" "+s.project).toLocaleLowerCase().includes(sessionNeedle)):view.snapshot?.sessions??[]);
  const events=$derived((selected?selected.activity:view.snapshot?.monitor?.activity??[]).slice().reverse() as EventRow[]);
  const formattedEvents=$derived(activityRows(events));
  const visibleEvents=$derived(filterActivityRows(formattedEvents,query,issuesOnly));
  const issueCount=$derived(events.reduce((count,event)=>count+Number(event.ok===false),0));
  const connection=$derived(connectionView(view.connection,view.snapshot?.monitor));
  const accessUnavailable=$derived(view.connection==="denied"||view.snapshot?.sessionAccess==="unavailable");
  const currentDiff=$derived(view.diff?.relativePath===expandedPath?view.diff:null);
  const codeLines=$derived(diffLines(currentDiff?.text??""));
  const panelReady=$derived(!view.loading&&detailReady&&(view.tab!=="Changes"||!!view.changes&&(!expandedPath||!!currentDiff&&!view.diffLoading))&&(view.tab!=="Output"||!job||!!selected?.output||!view.snapshot?.commands?.["job.output"]?.available||view.output?.jobId===job.jobId&&!view.outputLoading));
  function available(action:string){return view.connection==="connected"&&view.snapshot?.commands?.[action]?.available===true&&!view.busy;}
  let scrollPersistTimer: ReturnType<typeof setTimeout> | undefined;
  function persistView(){
    clearTimeout(scrollPersistTimer);scrollPersistTimer=undefined;
    if(!store||!view.snapshot?.scopeId||accessUnavailable)return;
    store.write(view.snapshot.scopeId,view.selectedId,view.tab,scrollOffsets);
  }
  function recordScroll(){
    if(!scrollRegion||pendingScrollRestore)return;
    scrollOffsets[view.tab]=scrollRegion.scrollTop;
    if(scrollPersistTimer===undefined){
      scrollPersistTimer=setTimeout(()=>{scrollPersistTimer=undefined;persistView();},250);
    }
  }
  function scheduleRefresh(){
    refreshPending=true;
    if(view.loading||view.busy||refreshTimer!==undefined)return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=undefined;
      if(!active||view.loading||view.busy)return;
      refreshPending=false;void model?.refresh();
    },150);
  }
  function requestQuit(){showMenu=false;quitOpen=true;}
  function closeDetails(){
    inspector=null;selectedEvent=null;selectedEvidence=null;copied="";
    inspectorInvoker?.focus();
  }
  function showDetails(kind:"session"|"event"|"agent"|"evidence",event?:EventRow,evidence?:typeof selectedEvidence){
    inspectorInvoker=document.activeElement instanceof HTMLElement?document.activeElement:null;
    inspector=kind;selectedEvent=event??null;selectedEvidence=evidence??null;copied="";showMenu=false;
  }
  async function copyValue(value:string,label:string){
    try{
      if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(value);
      else{
        const field=document.createElement("textarea");
        field.value=value;field.style.position="fixed";field.style.opacity="0";document.body.append(field);field.select();
        const success=document.execCommand("copy");field.remove();if(!success)throw Error("copy");
      }
      copied=label+" copied";
    }catch{copied="Copy unavailable";}
  }
  function select(id:string){
    showSessions=false;showMenu=false;
    if(id===view.selectedId)return;
    model?.select(id);chosenJob="";void model?.refresh();
  }
  function pickTab(tab:string){
    recordScroll();if(tab==="Changes"&&view.tab!==tab)model?.invalidateChanges();model?.setTab(tab);closeDetails();
  }
  function tabKey(event:KeyboardEvent,index:number){
    if(!selected)return;
    let next=index;
    if(event.key==="ArrowRight")next=(index+1)%TABS.length;
    else if(event.key==="ArrowLeft")next=(index+TABS.length-1)%TABS.length;
    else if(event.key==="Home")next=0;
    else if(event.key==="End")next=TABS.length-1;
    else return;
    event.preventDefault();pickTab(TABS[next]);
    document.getElementById("tab-"+TABS[next].toLowerCase())?.focus();
  }
  async function toggleSearch(){
    showSearch=!showSearch;if(!showSearch)query="";else{await tick();searchInput?.focus();}
  }
  async function toggleSessionSearch(){
    showSessionSearch=!showSessionSearch;if(!showSessionSearch)sessionQuery="";else{await tick();sessionInput?.focus();}
  }
  function keyboard(event:KeyboardEvent){
    if(event.key==="Escape"&&!quitOpen){
      if(inspector)closeDetails();showMenu=false;showSessions=false;
      if(showSearch){showSearch=false;query="";document.getElementById("toggle-search")?.focus();}
    }
    const target=event.target as HTMLElement;
    if(event.key==="/"&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!["INPUT","TEXTAREA","SELECT"].includes(target?.tagName)&&!quitOpen){
      event.preventDefault();if(!showSearch)void toggleSearch();else searchInput?.focus();
    }
  }
  function refresh(){
    if(view.loading||view.busy)return;
    if(view.tab==="Changes"&&selected)void model?.loadChanges();
    else if(view.tab==="Output"&&job)void model?.loadOutput(job.jobId);
    else void model?.refresh();
  }
  function onSnapshot(next:typeof view){
    const oldScope=view.snapshot?.scopeId,newScope=next.snapshot?.scopeId;
    const selectionChanged=view.selectedId!==next.selectedId,scopeChanged=oldScope!==newScope,tabChanged=view.tab!==next.tab;
    if(selectionChanged||scopeChanged||next.connection==="denied"||next.snapshot?.sessionAccess==="unavailable"){
      chosenJob="";expandedPath="";changesOpened=false;outputRequested="";inspector=null;selectedEvent=null;selectedEvidence=null;copied="";
      query="";issuesOnly=false;
      if(!(newScope===restoredScope&&next.selectedId===restoredSelection))scrollOffsets={};
      pendingScrollRestore=true;viewGeneration++;
    }
    if(newScope===restoredScope&&next.selectedId===restoredSelection){restoredScope=null;restoredSelection=null;}
    if(tabChanged){pendingScrollRestore=true;viewGeneration++;}
    if(next.loading){refreshPending=false;clearTimeout(refreshTimer);refreshTimer=undefined;}
    view=next;
    if(next.connection==="denied"||next.snapshot?.sessionAccess==="unavailable"){
      store?.clear();scrollOffsets={};pendingScrollRestore=false;
    }else if(selectionChanged||scopeChanged||tabChanged)persistView();
    if(next.changes?.state==="ready"){
      if(!changesOpened){expandedPath=next.changes.files[0]?.path??"";changesOpened=true;}
      else if(expandedPath&&!next.changes.files.some(file=>file.path===expandedPath))expandedPath="";
    }
    if(refreshPending&&!next.loading&&!next.busy)scheduleRefresh();
  }
  onMount(()=>{
    active=true;
    let unsubscribe:(()=>void)|undefined;
    try{store=createViewStateStore(localStorage);}catch{}
    void(async()=>{
      try{
        const transport=await createTransport(new URLSearchParams(location.search).get("fixture")==="1");
        if(!active)return;
        fixture=transport.fixture;
        model=createPresentationModel({snapshot:transport.snapshot,command:transport.command,
          restoreSelection:scope=>{
            const saved=store?.read(scope);restoredScope=scope;restoredSelection=saved?.selectedId??null;scrollOffsets=saved?.scroll??{};
            return restoredSelection;
          },
          restoreTab:scope=>store?.read(scope)?.tab??"Activity",
          rememberSelection:(scope,id)=>{if(id)store?.write(scope,id,view.tab,scrollOffsets);else store?.clear();},
          notify:onSnapshot});
        try{
          const stop=await transport.subscribe(message=>{
            if(active&&model?.events(message)){
              if(view.loading||view.busy){refreshPending=false;clearTimeout(refreshTimer);refreshTimer=undefined;}
              else scheduleRefresh();
            }
          },()=>model?.disconnected(),()=>{if(active)scheduleRefresh();},()=>{if(active)requestQuit();});
          if(!active){stop();return;}unsubscribe=stop;
        }catch{/* Refresh remains available; snapshot authorization still applies. */}
        if(active)await model.refresh();
        if(active){try{const ready=await transport.ready();if(active&&ready?.quitRequested)requestQuit();}catch{/* Older shells still support manual Quit. */}}
      }catch{if(active)view={...view,connection:"disconnected",error:"Agent unavailable."};}
    })();
    return ()=>{persistView();active=false;viewGeneration++;clearTimeout(refreshTimer);unsubscribe?.();model?.dispose();};
  });
  $effect(()=>{
    if(!active||!model||view.connection!=="connected"||view.loading||view.busy||view.changesLoading||view.diffLoading||!selected||!detailReady)return;
    if(view.tab==="Changes"){
      if(!view.changes||view.changes.stale){void model.loadChanges();return;}
      if(expandedPath&&(!view.diff||view.diff.relativePath!==expandedPath))void model.loadDiff(expandedPath);
    }else if(view.tab==="Output"&&job&&available("job.output")){
      const key=view.selectedId+":"+job.jobId;
      if(view.output?.jobId!==job.jobId&&outputRequested!==key){outputRequested=key;void model.loadOutput(job.jobId,{reset:true});}
    }
  });
  $effect(()=>{
    if(scrollRegion&&pendingScrollRestore&&panelReady){
      const generation=viewGeneration,top=scrollOffsets[view.tab]??0,target=scrollRegion;
      pendingScrollRestore=false;
      void tick().then(()=>{if(active&&viewGeneration===generation&&target===scrollRegion)target.scrollTop=top;});
    }
  });
  $effect(()=>{
    if(!quitDialog)return;
    if(quitOpen&&!quitDialog.open){quitDialog.showModal();quitCancel?.focus();}
    else if(!quitOpen&&quitDialog.open)quitDialog.close();
  });
</script>

<svelte:window onkeydown={keyboard} onpagehide={persistView} onlanguagechange={resetTimeFormatter}/>
<div class="monitor" data-fixture={fixture}>
  <div id="shell" class="shell" class:details-open={!!inspector} class:sidebar-open={showSessions}>
    <header class="app-header">
      <button id="toggle-sidebar" class="icon-button mobile-menu" aria-label="Toggle sessions" aria-expanded={showSessions} onclick={()=>showSessions=!showSessions}><Icon name="menu"/></button>
      <div class="brand"><Icon name="relay"/><strong>Chat Relay</strong>{#if fixture}<span class="fixture-label">Sample</span>{/if}</div>
      <div class="connection" role="status"><span id="connection-dot" class={"status-dot "+connection.tone}></span><span id="connection-label">{connection.label}</span></div>
      <button class="icon-button" aria-label="Refresh" title="Refresh" disabled={view.loading||view.busy||!model} onclick={refresh}><Icon name="refresh"/></button>
      <div class="agent-menu-anchor">
        <button class="icon-button" aria-label="Agent menu" title="Agent menu" aria-expanded={showMenu} onclick={()=>showMenu=!showMenu}><Icon name="more"/></button>
        {#if showMenu}<div class="agent-menu"><button onclick={()=>showDetails("agent")}>Agent details</button><button disabled={!available("agent.quit")} onclick={requestQuit}>Quit agent</button></div>{/if}
      </div>
    </header>
    <aside class="sidebar" aria-label="Sessions">
      <div class="sidebar-heading"><span>Sessions</span><button class="icon-button" aria-label="Search sessions" title="Search sessions" aria-expanded={showSessionSearch} onclick={toggleSessionSearch}><Icon name="search"/></button></div>
      {#if showSessionSearch}<label class="session-search"><input bind:this={sessionInput} type="search" aria-label="Find a session" maxlength="200" placeholder="Find a session…" bind:value={sessionQuery}/></label>{/if}
      <div id="session-list" class="session-list" aria-busy={view.loading}>
        {#each visibleSessions as session (session.taskSessionId)}
          <button class="session-item" class:selected={view.selectedId===session.taskSessionId} aria-label={session.title} aria-pressed={view.selectedId===session.taskSessionId} title={session.title} onclick={()=>select(session.taskSessionId)}>
            <span class="session-name"><span class={"status-dot "+statusTone(session.status)}></span><span class="name">{session.title}</span></span>
            <span class="session-sub"><span class="project-name">{session.project||"No project"}{#if session.title==="Untitled session"&&(session.createdAt||session.updatedAt)} · {timeLabel(session.updatedAt||session.createdAt)}{/if}</span><span>{sessionLabel(session.status)}</span></span>
          </button>
        {:else}<div class="sidebar-empty">{accessUnavailable?"Sessions unavailable":sessionQuery?"No matching sessions":view.snapshot?"No sessions yet":view.connection==="connecting"?"Loading sessions…":"Sessions unavailable"}</div>{/each}
      </div>
      {#if view.snapshot?.next||view.pages.length}<div class="pagination"><button disabled={!view.pages.length||view.loading} onclick={()=>model?.previousPage()}>Previous</button><span>{view.pages.length+1}</span><button disabled={!view.snapshot?.next||view.loading} onclick={()=>model?.nextPage()}>Next</button></div>{/if}
    </aside>
    <main class="workspace" aria-label="Session workspace">
      <section class="session-heading">
        <div class="heading-text"><h1 id="session-title">{selected?.title??"Select a session"}</h1>
          {#if selected}<div class="session-meta"><span class="project-name">{selected.project||"No project"}</span>{#if selected.taskKey}<i aria-hidden="true">·</i><span>{selected.taskKey}</span>{/if}<i aria-hidden="true">·</i><span id="session-state">{sessionLabel(selected.status)}</span></div>{/if}
        </div>
        {#if selected}<button class="icon-button" aria-label="Session details" title="Session details" aria-expanded={inspector==="session"} onclick={()=>inspector==="session"?closeDetails():showDetails("session")}><Icon name="info"/></button>{/if}
      </section>
      {#if accessUnavailable}<div id="state-banner" class="state-banner" role="alert">Access unavailable. Local view cleared.</div>
      {:else if view.connection==="disconnected"}{#if view.snapshot}<div id="state-banner" class="state-banner" role="status">Last known data</div>{/if}
      {:else if view.gap}<div id="state-banner" class="state-banner" role="status">Refreshing activity…</div>
      {:else if view.actionError}<div id="state-banner" class="state-banner" role="alert">{view.actionError}</div>
      {:else if view.actionNotice}<div id="state-banner" class="state-banner" role="status">Session unavailable</div>{/if}
      <div class="tabs" role="tablist" aria-label="Session views">
        {#each TABS as tab,index}<button id={"tab-"+tab.toLowerCase()} class="tab" class:active={view.tab===tab} role="tab" aria-label={tab} aria-selected={view.tab===tab} aria-controls={"panel-"+tab.toLowerCase()} tabindex={view.tab===tab?0:-1} disabled={!selected&&tab!=="Activity"} onkeydown={event=>tabKey(event,index)} onclick={()=>pickTab(tab)}>{tab}{#if tab==="Activity"&&events.length}<span>{events.length}</span>{/if}</button>{/each}
      </div>
      <div id={"panel-"+view.tab.toLowerCase()} class="view" class:output-view={view.tab==="Output"} role="tabpanel" aria-labelledby={"tab-"+view.tab.toLowerCase()} aria-busy={view.loading||view.changesLoading||view.outputLoading}>
        {#if view.tab==="Activity"}
          <div class="activity-toolbar"><div class="filters" role="group" aria-label="Filter events"><button id="filter-all" class="filter" class:active={!issuesOnly} aria-pressed={!issuesOnly} onclick={()=>issuesOnly=false}>All</button><button id="filter-issues" class="filter" class:active={issuesOnly} aria-pressed={issuesOnly} onclick={()=>issuesOnly=true}>Issues{#if issueCount}<span>{issueCount}</span>{/if}</button></div>
            <div class="search-controls">{#if showSearch}<label id="event-search-field" class="search-box"><input id="event-search" bind:this={searchInput} aria-label="Search activity" maxlength="200" placeholder="Search…" autocomplete="off" bind:value={query}/></label>{/if}<button id="toggle-search" class="icon-button" aria-label="Search activity" aria-expanded={showSearch} title="Search activity (/)" onclick={toggleSearch}><Icon name="search"/></button></div>
          </div>
        {:else if view.tab==="Changes"&&view.changes?.state==="ready"}
          <div class="changes-toolbar"><span>{view.changes.files.length}{view.changes.truncated?"+":""} {view.changes.files.length===1?"file":"files"}</span><span class="change-total">{#if view.changes.files.length&&view.changes.files.every(f=>f.additions!==null)}<span class="added">+{view.changes.files.reduce((sum,f)=>sum+f.additions,0)}</span>{/if}{#if view.changes.files.length&&view.changes.files.every(f=>f.deletions!==null)}<span class="deleted">−{view.changes.files.reduce((sum,f)=>sum+f.deletions,0)}</span>{/if}</span></div>
        {:else if view.tab==="Output"&&job}
          <div class="output-toolbar">{#if (selected?.jobs.length??0)>1}<select aria-label="Select job" bind:value={chosenJob} onchange={()=>outputRequested=""}><option value="">Current job</option>{#each selected?.jobs??[] as item,index}<option value={item.jobId}>Job {index+1} · {jobLabel(item)}</option>{/each}</select>{:else}<span>{jobLabel(job)}</span>{/if}<button class="text-button" disabled={!available("job.output")} onclick={()=>model?.loadOutput(job.jobId)}>{view.outputLoading?"Reading…":view.output?.hasMore?"Read more":"Refresh output"}</button></div>
        {/if}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Named region supports keyboard scrolling.) -->
        <div bind:this={scrollRegion} class="panel-scroll" class:event-list={view.tab==="Activity"} class:changes-list={view.tab==="Changes"} class:evidence-list={view.tab==="Evidence"} tabindex="0" role="region" aria-label={view.tab+" details"} onscroll={recordScroll}>
          {#if accessUnavailable}<div class="empty-view"><h2>{view.tab} unavailable</h2></div>
          {:else if view.selectedId&&!detailReady}<div class="empty-view"><h2>Loading {view.tab.toLowerCase()}…</h2></div>
          {:else if view.tab==="Activity"}
            {#if !view.snapshot&&view.connection==="connecting"}<div class="loading-lines" aria-label="Loading activity"><div class="loading-line"></div><div class="loading-line"></div><div class="loading-line"></div></div>
            {:else if !view.snapshot}<div class="empty-view"><h2>Activity unavailable</h2></div>
            {:else}
              {#each visibleEvents as row, index (row.event.requestId || index)}
                {@const {event,formatted}=row}
                <button class="event-row" class:selected={inspector==="event"&&selectedEvent===event} data-status={formatted.failed?"issue":"ok"} aria-label={formatted.title} onclick={()=>showDetails("event",event)}>
                  <span class="event-icon"><Icon name={formatted.icon}/></span><span class="event-text"><span class="event-title">{formatted.title}{#if formatted.running}<span class="running-label"> · Running</span>{/if}</span>{#if formatted.detail}<span class="event-detail">{formatted.detail}</span>{/if}</span><time class="event-time" datetime={event.at||undefined}>{event.time||timeLabel(event.at)}</time>
                </button>
              {:else}<div class="empty-view"><h2>{query||issuesOnly?"No matching activity":"No activity yet"}</h2>{#if query||issuesOnly}<button onclick={()=>{query="";issuesOnly=false;}}>Clear filters</button>{/if}</div>{/each}
            {/if}
          {:else if view.tab==="Changes"}
            {#if !selected}<div class="empty-view"><h2>Select a session</h2></div>
            {:else if view.changesLoading&&!view.changes}<div class="empty-view"><h2>Loading changes…</h2></div>
            {:else if view.changes?.state==="unavailable"}<div class="empty-view"><h2>Changes unavailable</h2>{#if view.changes.reason}<p>{view.changes.reason}</p>{/if}</div>
            {:else if view.changes}
              {#each view.changes.files as file (file.path)}
                <article class="change-file">
                  <button class="file-heading" aria-label={file.path} aria-expanded={expandedPath===file.path} onclick={()=>{expandedPath=expandedPath===file.path?"":file.path;}}>
                    <span class="file-chevron"><Icon name="chevron"/></span><span class={"file-status "+fileStatusCode(file.status)} title={fileStatusLabel(file.status)}>{fileStatusCode(file.status)}</span><span class="file-path" title={file.previousPath?file.previousPath+" → "+file.path:file.path}>{file.path}</span><span class="file-stats">{#if file.additions!==null}<span class="added">+{file.additions}</span>{/if}{#if file.deletions!==null}<span class="deleted">−{file.deletions}</span>{/if}{#if file.binary}<span>Binary</span>{/if}</span>
                  </button>
                  {#if expandedPath===file.path}
                    {#if !currentDiff}<div class="diff-notice">Loading diff…</div>
                    {:else if currentDiff.state==="unavailable"}<div class="diff-notice">{currentDiff.binary?"Binary file":currentDiff.reason||"Diff unavailable"}</div>
                    {:else}
                      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Read-only code supports keyboard scrolling.) -->
                      <div class="diff-scroll" tabindex="0" role="region" aria-label={"Diff for "+file.path}><div class="diff-codeblock">{#each codeLines as line}<div class={"diff-line "+line.type}><span class="diff-number" aria-hidden="true">{line.oldLine}</span><span class="diff-number" aria-hidden="true">{line.newLine}</span><span class="diff-sign">{line.sign}</span><span class="diff-code">{line.text}</span></div>{/each}</div></div>
                      {#if currentDiff.truncated}<p class="content-notice">Diff truncated</p>{/if}
                    {/if}
                  {/if}
                </article>
              {:else}<div class="empty-view"><h2>{view.changes.truncated?"Some changes are unavailable":"No file changes"}</h2></div>{/each}
              {#if view.changes.truncated}<p class="content-notice">Some files are not shown</p>{/if}
            {:else}<div class="empty-view"><h2>Loading changes…</h2></div>{/if}
          {:else if view.tab==="Output"}
            {#if view.output?.jobId===job?.jobId&&view.output}{#if view.output.unavailable}<div class="empty-view"><h2>Output unavailable</h2></div>{:else}<pre id="output-text">{view.output.text||"No output yet"}</pre>{/if}{#if view.output.truncated}<p class="content-notice">Some output is no longer retained</p>{/if}
            {:else if view.outputLoading}<div class="empty-view"><h2>Loading output…</h2></div>
            {:else if selected?.output}<pre id="output-text">{selected.output.text}</pre>{#if selected.output.truncated}<p class="content-notice">Output truncated</p>{/if}
            {:else}<div class="empty-view"><h2>{job?"No output yet":"No job output"}</h2></div>{/if}
          {:else}
            {#each selected?.evidence??[] as evidence, index (evidence.evidenceId || index)}
              <button class="evidence-row" onclick={()=>showDetails("evidence",undefined,evidence)}><span>Verification record</span><span class:failure={["fail","failed"].includes(evidence.outcome)}>{verificationLabel(evidence.outcome)}</span><time>{timeLabel(evidence.observedAt)}</time></button>
            {:else}<div class="empty-view"><h2>Not verified</h2></div>{/each}
          {/if}
        </div>
        {#if selected?.historyGap||selected?.detailPartial}<div class="content-notice">{selected.historyGap?"Some earlier activity is no longer retained":"Some details are not shown"}</div>{/if}
      </div>
    </main>
    {#if inspector}
      <aside id="inspector" class="inspector" aria-label="Details">
        <div class="inspector-heading"><span>Details</span><button id="close-inspector" class="icon-button" aria-label="Close details" onclick={closeDetails}><Icon name="close"/></button></div>
        <div id="inspector-content">
          {#if inspector==="session"&&selected}
            <h2 class="inspector-title">{selected.title}</h2><div class="detail-result">{sessionLabel(selected.status)}</div>
            {#if selected.summary}<p class="detail-summary">{selected.summary}</p>{/if}
            <dl><dt>Project</dt><dd>{selected.project||"No project"}</dd>{#if selected.workspace}<dt>Workspace</dt><dd>{selected.workspace.label||selected.workspace.kind} · {selected.workspace.mode}</dd>{/if}{#if job}<dt>Current job</dt><dd>{jobLabel(job)}</dd>{/if}<dt>Session ID</dt><dd class="identifier">{selected.taskSessionId}<button class="icon-button" aria-label="Copy session ID" onclick={()=>copyValue(selected.taskSessionId,"Session ID")}><Icon name="copy"/></button></dd></dl>
            {#each selected.blockers??[] as blocker}<p class="detail-problem">{blocker}</p>{/each}
          {:else if inspector==="event"&&selectedEvent}
            {@const formatted=activityView(selectedEvent)}
            <h2 class="inspector-title">{formatted.title}</h2><div class="detail-result" class:issue={selectedEvent.ok===false}>{selectedEvent.ok===false?"Call failed":selectedEvent.ok===true?"Call completed":selectedEvent.status==="running"?"Running":"Outcome not recorded"}</div>
            <div class="detail-time">{selectedEvent.time||timeLabel(selectedEvent.at)}{#if Number.isFinite(selectedEvent.durationMs)} · {selectedEvent.durationMs} ms{/if}</div>
            <pre class="detail-code">{formatted.action}{#if selectedEvent.path}{"\n"+selectedEvent.path}{/if}</pre>
            {#if selectedEvent.requestId}<dl><dt>Request ID</dt><dd class="identifier">{selectedEvent.requestId}<button class="icon-button" aria-label="Copy request ID" onclick={()=>copyValue(selectedEvent.requestId??"","Request ID")}><Icon name="copy"/></button></dd></dl>{/if}
          {:else if inspector==="agent"}
            <h2 class="inspector-title">{view.snapshot?.monitor?.agentName||"Local agent"}</h2><dl><dt>Connection</dt><dd>{connection.label}</dd>{#if view.snapshot?.monitor}<dt>Version</dt><dd>{view.snapshot.monitor.version||"Unknown"}</dd><dt>Uptime</dt><dd>{durationLabel(view.snapshot.monitor.uptimeSeconds)}</dd><dt>Tool calls</dt><dd>{view.snapshot.monitor.calls}</dd><dt>Earlier errors</dt><dd>{view.snapshot.monitor.errors}</dd>{/if}</dl>
          {:else if inspector==="evidence"&&selectedEvidence}
            <h2 class="inspector-title">Verification record</h2><dl><dt>Recorded outcome</dt><dd>{selectedEvidence.outcome||"Not verified"}</dd><dt>Check</dt><dd>{selectedEvidence.checkId}</dd><dt>Kind</dt><dd>{selectedEvidence.kind}</dd><dt>Observed</dt><dd>{selectedEvidence.observedAt}</dd><dt>Evidence ID</dt><dd class="identifier">{selectedEvidence.evidenceId}<button class="icon-button" aria-label="Copy evidence ID" onclick={()=>copyValue(selectedEvidence.evidenceId,"Evidence ID")}><Icon name="copy"/></button></dd></dl><p class="detail-summary">Recorded result; current inputs may have changed.</p>
          {/if}
          {#if copied}<p class="copy-notice" role="status">{copied}</p>{/if}
        </div>
      </aside>
    {/if}
  </div>
</div>
<dialog bind:this={quitDialog} class="quit-dialog" aria-labelledby="quit-title" oncancel={event=>{event.preventDefault();quitOpen=false;}}>
  <h2 id="quit-title">Quit Chat Relay?</h2><p>The agent will stop. Active jobs may be interrupted.</p><div class="dialog-actions"><button bind:this={quitCancel} onclick={()=>quitOpen=false}>Cancel</button><button class="danger-button" disabled={!available("agent.quit")} onclick={()=>{quitOpen=false;void model?.act("agent.quit",{confirmed:true});}}>Quit agent</button></div>
</dialog>
