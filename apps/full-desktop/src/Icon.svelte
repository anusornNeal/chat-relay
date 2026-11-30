<script lang="ts">
  let {name="activity"}=$props<{name?:string}>();
  const paths:Record<string,string>={
    relay:"M4 7h11l-3-3M20 17H9l3 3M17 7h1a3 3 0 0 1 3 3v1M7 17H6a3 3 0 0 1-3-3v-1",
    search:"M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM16 16l4 4",
    menu:"M4 6h16M4 12h16M4 18h16",activity:"M3 12h4l3-7 4 14 3-7h4",
    terminal:"m5 7 5 5-5 5M13 17h6",file:"M14 3H5v18h14V8ZM14 3v5h5M8 13h8M8 17h5",
    close:"m6 6 12 12M18 6 6 18",alert:"m12 3 10 18H2ZM12 9v5M12 17v1",
    layers:"m12 3 10 5-10 5L2 8ZM3 13l9 5 9-5M3 18l9 5 9-5",
    info:"M12 8v.1M12 11v6M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    more:"M5 12h.01M12 12h.01M19 12h.01",copy:"M8 7h12v14H8ZM16 7V3H4v14h4",
    refresh:"M20 7v5h-5M4 17v-5h5M6.1 6.1a8 8 0 0 1 13.4 3M17.9 17.9a8 8 0 0 1-13.4-3",
    chevron:"m9 5 7 7-7 7",power:"M12 3v9M6.3 5.7a9 9 0 1 0 11.4 0"
  };
</script>
<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width={name==="more"?3:1.6} stroke-linecap="round" stroke-linejoin="round"><path d={paths[name]??paths.activity}/></svg>
