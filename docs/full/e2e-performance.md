# Candidate 19: coding workflow E2E optimization

Measured on 2026-11-30 (Asia/Bangkok), Windows x64, coordinator Node v24.22.1.

**The optimized Full call pattern reduces combined warm workflow median from 1342.95 to 894.79 ms (33.37%), with 17 median MCP calls reduced to 3.** Both execution orders show improvement. Full remains 2.73 times the Lite warm median on this small fixture.

This is an authenticated loopback MCP → Worker → actual CLI/Core → installed Full measurement. It does not measure ChatGPT planning, model tool selection, WAN latency, or production connector wall time. “E2E” here means retrieval through the observed edit and successful test completion in an already initialized workspace.

## Results

| Mode | Warm samples | Warm median | Warm observed range | Calls per workflow | Median returned payload |
| --- | ---: | ---: | ---: | ---: | ---: |
| Lite | 24 | 328.24 ms | 318.73–368.60 ms | 4 | 1,339 B |
| Full, existing serial call pattern | 12 | 1342.95 ms | 1295.07–1547.21 ms | 17–18 | 7,939 B |
| Full, batched retrieval + bounded wait | 12 | 894.79 ms | 885.89–955.77 ms | 3 | 5,854 B |

Warm excludes trial 0 separately from each mode in each block. Including every trial, medians are Lite 333.81 ms (28), Full serial 1342.95 ms (14), and Full optimized 899.90 ms (14). There are 56 successful workflows total.

The combined warm reduction is 448.16 ms, or 1.501× latency speedup for this sequential workflow. Concurrent throughput was not measured. Median calls fall 82.35%; returned payload bytes fall 26.26%. Payload bytes are serialized operation results, not wire traffic or model tokens.

| Full order within a block | Serial warm median | Optimized warm median | Reduction |
| --- | ---: | ---: | ---: |
| Serial → optimized | 1,375.30 ms | 893.92 ms | 35.00% |
| Optimized → serial | 1,321.60 ms | 904.91 ms | 31.53% |

The reverse block addresses the latency drift observed in the first block. These two small blocks do not establish a production SLO or universal speedup.

## What changed

### One scoped retrieval request

Optional capability `full.intelligence.batch` extends `full.intelligence.refresh` with up to four read-only `queries` and four `readPaths`.

```json
{
  "operation": "full.intelligence.refresh",
  "input": {
    "taskSessionId": "task-id",
    "queries": [
      {"kind": "symbols", "query": "value0"},
      {"kind": "dependencies", "files": ["source-0.ts"], "direction": "consumers"}
    ],
    "readPaths": ["source-0.ts", "source-1.ts"]
  }
}
```

A single authenticated resource admission and fresh Git binding inspection cover refresh, queries and source reads. Queries execute only after successful publication. Fresh Core reads retain canonical path, current authorization, file-handle identity and TOCTOU checks. Parallel reads all settle before releasing the shared lease.

Each result explicitly reports success or failure. A source read is bounded to 8,192 bytes and the combined response to 40,000 UTF-8 JSON bytes. Oversized source is rejected explicitly, not silently sliced. `batchComplete` describes requested-item delivery; graph coverage remains separately reported. Queries and file observations are not an atomic filesystem snapshot.

The caller needs to know queries/paths up front. Discovering new paths from an earlier result can still require another request.

### Short jobs return their observed outcome without polling

Optional capability `full.jobs.wait` adds `waitMs: 0..8000` to existing `full.job.start` and `full.job.read`.

```json
{
  "operation": "full.job.start",
  "input": {
    "taskSessionId": "task-id",
    "idempotencyKey": "verify-attempt-1",
    "command": "node --test bench.test.mjs",
    "timeoutMs": 10000,
    "waitMs": 8000
  }
}
```

Waiting uses completion notifications rather than repeated store/status calls. The wait budget applies to observation after acceptance; it is not the total RPC deadline. Expiry returns the job handle/current state and bounded output, keeping the durable job running.

`settled:true` requires a durable terminal state and release of the exact matching Core claims. It does not mean the command succeeded; inspect state and exit code. Unknown outcomes and lost acknowledgements remain fenced. Concurrent retries share acceptance, keep independent wait budgets and never replay an accepted command. Wait options do not change execution identity.

The implementation also handles completion before acceptance delivery, verification-bound retries after cache loss, output pagination, caller timeouts and removable waiter cleanup. Omitted options preserve the earlier response shape, and older artifacts reject unsupported optional features.

### Windows native guard paths

Native guard opening now uses Rust's Windows file opening support while retaining exclusive ownership and reparse-point checks. A real 362-unit guard path containing Thai text passes launch, live ownership, exit 17, persisted recovery receipt and duplicate-launch fencing. This removes the short-runtime-root workaround needed by the earlier comparison.

## Remaining measured cost

| Warm phase median | Existing Full pattern | Optimized Full pattern |
| --- | ---: | ---: |
| Retrieval, all requests | 569.34 ms | 253.79 ms |
| Exact scoped edit | 79.79 ms | 78.44 ms |
| Job start request | 128.25 ms | 560.09 ms, includes completion and output |
| Status requests | 271.37 ms | 0 |
| Output read request | 24.70 ms | 0 |
| Outside timed RPC steps | 264.70 ms | 0.41 ms |

Individual phase medians are not additive to the overall median. The largest optimized phase is the roughly 560 ms contained job lifecycle. This includes launch, test execution, durable persistence and claim release; this measurement does not isolate each internal stage.

For tiny unscoped tasks, Lite still has lower measured latency. Full adds semantic retrieval, workspace authority and durable job lifecycle. Scoped mutations must retain their workspace binding; a faster Legacy path is not a substitute for those guarantees.

## Method and comparison limits

- Both Full patterns use the **same installed GUI Candidate 19**, with matching runtime source. The serial case is a control using the old call pattern, not an untouched Candidate 18 binary.
- Two blocks run Lite before and after Full; the second block reverses Full order. Seven workflow trials per mode per block; 20 component samples per mode.
- Identical Git fixture: 64 TypeScript sources in an import chain plus an actual Node test. Retrieve `value0` and its consumer/source, change `return 1` to `return 2`, run `node --test bench.test.mjs`, assert exit 0 and expected output, then restore original bytes.
- The fixture explicitly binds a main-mode workspace so all variants operate on the same files. Isolated worktree authorization is tested separately in integration coverage.
- Lite uses lexical Git grep plus a multi-file read. Full uses symbols/dependencies and scoped reads. The algorithms and returned semantic information are not equivalent on arbitrary repositories.
- Existing Full polling uses a harness-selected 25 ms delay. That polling frequency is not an API requirement. Batching and bounded wait remove those caller round-trips.
- Startup, session/workspace setup and the initial cold index are outside the measured workflow. Full setup was about 0.80–0.96 s. Startup also includes GUI process observation for Full, so startup timings are not cleanly comparable.
- Usage persistence is disabled equally. OS cache and external load are not controlled. Warm refresh still reconciles current fixture files.
- The earlier Candidate 18 direct-`/relay` three-trial comparison is separate evidence and must not be spliced into this MCP table.

## Verification and evidence

- **69/69** selected contract, Core/host, resource, recovery, workspace, lifecycle and Windows native regression tests passed, with no skips.
- Separate no-quota regression passed.
- **23** installed authenticated MCP scenarios passed, including optional batch/wait, authority/traversal denial, nonzero exit, idempotency, actual host crash, runner restart, durable recovery and verification evidence.
- **56/56** benchmark workflows passed.
- Both benchmark teardowns are confirmed: 8 runner exits, 4 Full store-owner releases, zero remaining/unknown managed or Worker processes, and removed fixtures.
- One auxiliary budget miss remains recorded in the first serial control: added Legacy `fs.stat` P95 +8.18 ms against a +5 ms target. The optimized block and the entire reverse block meet their sampled auxiliary targets. The first control miss is not erased or treated as universal regression evidence.

Implementation commit: `73ca858a1ba4c8e1c43c3e159daf32c663fe9d70`. Counterbalanced harness commit: `5ca477da636917730f035c5ef921e84b55f4b8a0`; runtime/contract/Core/Worker code is unchanged between those commits. Candidate 19 runtime fingerprint: `894288f5ffeb677dcc58cd3653d0e6492200f897074e21d558c9d180544ab5bf`.

| Artifact | SHA-256 |
| --- | --- |
| Headless Candidate 19 | `54fa817b7bc79c5df7364d6c5c50bc1b2754c150f8c4385592f14cc1111b4a79` |
| GUI Candidate 19 | `ca507e7d31fba3f00859601c8a422814fc9f8ba182725966b3ccf6008f335c66` |

Packages are local unsigned candidates, installed in the fixtures using ephemeral test trust. Production is still Candidate 18; activating these options through the live connector requires matching Worker, Core and Full rollout. No public release approval is implied.

Raw evidence is under `.workspace/p0-verification/`; the compact numerical record is [e2e-candidate19.json](e2e-candidate19.json).

| Evidence | SHA-256 |
| --- | --- |
| `e2e19-mcp-performance.json` | `5f2c80d24e298437ac39d4fdc823edbd3f95d39afcf4215015732c3e68ee83da` |
| `e2e19-mcp-reverse.json` | `11df2c2bd0e91bfb436e829470c56b4d103622a4bce3ac05aa7d9c946f175500` |
| `e2e19-regression-r1.log` | `d712e84952f160019d09b296521f14b3ea328db8bfcc4265c2a85687e3912ba4` |
| `e2e19-installed-mcp.log` | `c9b304d41ffbf33636633e8a37e27eb1cdb24c560c34f9b05506bf1de50e3dbb` |
| `e2e19-package-headless.log` | `c8da7a22977fd05a4ae3af0263f8fbe8480301c5d8e50521d77a778e163600d8` |
| `e2e19-package-gui.log` | `ed67ecb2904bcbe1ef7047a9ba245280312ee6d88572db56d9eab7a145ec237d` |

## Reproduce

Use a supported Node executable and the verified local packages. The existing performance runner shares setup and teardown with the component benchmark instead of duplicating that harness.

```powershell
$perfNode=(Resolve-Path ../../builds/rel60-node24/node_modules/node-win-x64/bin/node.exe).Path
& $perfNode scripts/full-packaging/performance.mjs ../../builds/rel60-candidate-check/1.0.0-candidate.19.headless-win32-x64 --gui ../../builds/rel60-candidate-check/1.0.0-candidate.19.gui-win32-x64 --coding-workflow --transport mcp --trials 7 --samples 20 --idle-ms 2000 --output .workspace/p0-verification/e2e19-mcp-performance.json
```

For the second block add `--reverse-full` and use a different output path. A process exit alone is insufficient: require completed workflows and confirmed teardown in the report.
