<script lang="ts">
  import { onMount } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  type Session = {id:string;project:string;title:string;status:string;changes:string[]};
  type Snapshot = {revision:number;connected:boolean;mode:string;sessions:Session[];activity:{at:string;message:string}[];job:{state:string;startedAt:string;exitCode:number|null}|null;output:string};
  let snapshot = $state<Snapshot|null>(null);
  let selected = $state("rel43");
  let tab = $state<"Activity"|"Changes"|"Output">("Activity");
  let error = $state("");
  let loading = $state(false);
  let seq = 0;
  let current = $derived(snapshot?.sessions.find(x => x.id === selected));
  async function refresh() {
    const request = ++seq;
    loading = true;
    try {
      const raw = await invoke<string>("snapshot");
      const value = JSON.parse(raw) as Snapshot & {error?:string};
      if (value.error) throw Error(value.error);
      if (request !== seq) return;
      snapshot = value;
      if (!snapshot.sessions.some(x => x.id === selected)) selected = snapshot.sessions[0]?.id ?? "";
      error = "";
    } catch (cause) {
      if (request === seq) error = String(cause);
    } finally { if (request === seq) loading = false; }
  }
  onMount(() => { void refresh(); });
</script>
<main>
  <header><div><strong>Relay Full</strong><small>Local companion · prototype</small></div><button onclick={refresh} disabled={loading} aria-label="Refresh session snapshot">{loading?"Loading…":"Refresh"}</button></header>
  <div class="connection" class:offline={!!error}><span class="dot"></span>{error?"Disconnected — cached view":snapshot?"Mock host connected":"Connecting"}</div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <section class="sessions" aria-label="Sessions">
    <h2>Chat Relay</h2>
    {#each snapshot?.sessions ?? [] as item (item.id)}
      <button class="session" class:active={selected === item.id} onclick={() => selected=item.id} aria-pressed={selected===item.id}><span>{item.title}</span><small>{item.status}</small></button>
    {/each}
  </section>
  <section class="detail" aria-label="Task details">
    <div class="title"><strong>{current?.title ?? "Select a session"}</strong><small>Revision {snapshot?.revision ?? "—"}</small></div>
    {#if snapshot?.job}<div class="job">Host job · {snapshot.job.state}{snapshot.job.exitCode === null?"":" · exit "+snapshot.job.exitCode}</div>{/if}
    <nav aria-label="Detail view">{#each ["Activity","Changes","Output"] as item}<button class:chosen={tab===item} onclick={() => tab=item as typeof tab} aria-pressed={tab===item}>{item}</button>{/each}</nav>
    <div class="scroll">
      {#if tab==="Activity"}
        {#each snapshot?.activity ?? [] as entry}<div class="entry"><small>{new Date(entry.at).toLocaleTimeString()}</small><span>{entry.message}</span></div>{/each}
        {#if !snapshot?.activity.length}<p>No activity.</p>{/if}
      {:else if tab==="Changes"}
        {#each current?.changes ?? [] as file}<div class="entry code">{file}</div>{/each}
      {:else}<pre>{snapshot?.output ?? "No output"}</pre>{/if}
    </div>
  </section>
  <footer>Prototype data only · no second cloud connection</footer>
</main>
<style>
  :global(*){box-sizing:border-box}
  :global(body){margin:0;background:#151619;color:#e8e9ec;font:13px system-ui,sans-serif}
  main{display:flex;flex-direction:column;height:100vh;min-width:280px;padding:14px;gap:12px}
  header{display:flex;align-items:center;justify-content:space-between;gap:8px}
  header strong{font-size:18px;display:block}
  small{display:block;color:#9ea4ae;font-size:11px;overflow-wrap:anywhere}
  button{background:#23252a;border:1px solid #383c44;color:inherit;padding:8px 10px;border-radius:7px;cursor:pointer;font:inherit}
  button:focus-visible{outline:2px solid #9ab7ee;outline-offset:2px} button:disabled{opacity:.55}
  .connection{display:flex;align-items:center;gap:7px;color:#a7cbb6;font-size:12px}
  .dot{width:7px;height:7px;border-radius:50%;background:#79b99a}
  .offline{color:#dfb17d}.offline .dot{background:#d6a36a}
  .error{font-size:12px;color:#dfb17d;overflow-wrap:anywhere;margin:0}
  .sessions{display:flex;flex-direction:column;gap:6px;max-height:34%;overflow:auto}
  h2{font-size:12px;color:#a4abb5;font-weight:500;margin:0 0 2px}
  .session{text-align:left;display:flex;flex-direction:column;gap:4px;overflow-wrap:anywhere}
  .session.active{border-color:#8293bc;background:#292e3a}
  .detail{min-height:0;flex:1;display:flex;flex-direction:column;border:1px solid #30333b;border-radius:9px;padding:12px;gap:10px}
  .title{display:flex;flex-direction:column;gap:5px;overflow-wrap:anywhere}
  .job{font-size:12px;color:#a7cbb6}
  nav{display:flex;gap:4px;flex-wrap:wrap}nav button{flex:1;padding:6px 3px}
  nav .chosen{background:#343b4c;border-color:#657394}
  .scroll{overflow:auto;min-height:0;flex:1}
  .entry{padding:8px 0;border-bottom:1px solid #292c33;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
  .code,pre{font:11px ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  pre{margin:0}footer{font-size:10px;color:#888f9b}
</style>
