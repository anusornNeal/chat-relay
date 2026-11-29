# Full diagnostics (REL-57)

Disposable local projections consume trusted, session-bound Core/REL-48 events. Normal mode allowlists IDs, known actions and numeric outcomes; free text, command arguments, paths, raw outputs and errors are never copied. Debug/profile require explicit confirmation and have bounded lazy expiry, with numeric metadata only. The projection retains at most 512 events, coalesces adjacent progress within a batch, and reports drops, expiry and producer discontinuities. Consumers pull snapshots; there is no slow subscriber callback in the ingest path.

A trusted broker must authorize scope, verify the producer and map task identity rather than infer it from arbitrary transport IDs. Optional authorized Core usage/resource snapshots are explicitly agent-wide, not attributed to the task. Recovery fetches authoritative state separately; pruning the diagnostic ring cannot delete the task repository. Export is explicit, scrubbed and returned locally; no automatic persistence/upload. Providers are called only on demand.

Legacy Core timings use Date.now and are labeled wall-clock-reported. New local intervals can be measured with beginLocalMeasurement (performance.now). Residual is unclassified elapsed time; inter-tool gaps are not hidden model reasoning. No token cost, CPU attribution, or model-efficiency estimate is invented.

Run node --test test/full-observability/*.test.mjs and node test/full-observability/benchmark.mjs. The benchmark measures synthetic local projection overhead only; live IPC, actual resource/store adapters, and integrated Lite/Full overhead are REL-60 gates.
