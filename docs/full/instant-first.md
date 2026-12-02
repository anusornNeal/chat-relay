# Full Instant-first task retrieval — Candidate 21 (2026-11-30)

> Historical experiment, superseded by the Core-first product direction. New Full artifacts do not ship these intelligence providers or require this workflow. Results below describe earlier candidates, not current capabilities.

Product direction: optimize actual Jira -> Flowly -> feature and Jira -> bug implementation workflows for Instant-class models; retain Jira/Figma requirement provenance, Flowly operational state, and Learn. No new tracker, local LLM, automatic card creation, or mandatory workflow checkpoint.

## Implementation

- Optional capability `full.intelligence.task-context`: `full.intelligence.refresh` accepts `taskContext:{consumerId,query,phase?,requirements?,learn?,budgetBytes?}`. Default 12000 UTF-8 JSON bytes, 4096–16000 accepted. Existing read/write authorization and fresh workspace binding are retained.
- One-shot pack ranks up to six distinct indexed files using bounded identifier/path/lexical signals, including camel-case and underscore terms within mixed Thai/English task text. Returns observed declaration/line previews, direct import/consumer candidates with resolution and source path, and same-package/module test-name candidates. File revision and per-file fingerprint remain explicit. Stale or mismatched graph data does not supply candidate edges; unstable observation suppresses code candidates. Exact repeated requirements are deduplicated. Required omissions remain explicit. No delivery ACK or cursor; ordinary context/ACK remains unchanged. Candidate 21 strips per-item delivery hashes and duplicated component stats from focused-only requests.
- Optional `full.workspace.read-batch`: `full.workspace.read` accepts `relativePaths` (1–4 unique case-insensitive paths) instead of `relativePath`. Uses one workspace admission, all reads settle, same canonical path/identity/authorization checks, explicit per-file errors, 8192 bytes per file and 40000 bytes combined. Does not refresh intelligence.
- Instant path: read live task source once, call focused retrieval only for meaningful discovery, read relevant live source via batch, implement scoped edit, verify once with existing bounded durable job wait. For trivial unscoped tasks retain Legacy tools. Candidates are advisory, not semantic proof of reuse/root cause/test correctness; Thai natural-language meaning is not translated or semantically understood. Large source files beyond scoped read size still need another authorized read strategy.

## Measured results

Actual authenticated loopback MCP -> Worker -> CLI/Core -> installed Full. Same 64-source TypeScript chain + actual Node test, start from identifier only, derive declaration/consumer paths, read source, edit, run test and verify output/exit. Both Full patterns use bounded durable wait; source restored each trial. Five trials per variant, warm trials 1–4. Lite run before/after. Candidate 21 reverses Full order relative to 20; changes pack representation, so compare each candidate within its own block, not a controlled cross-binary latency claim.

| Candidate | Lite warm median (n=8) | Full serial (n=4) | Focused (n=4) | Calls serial -> focused | Payload bytes serial -> focused |
| --- | ---: | ---: | ---: | ---: | ---: |
| 20 | 414.12 ms | 1490.54 ms | 1235.50 ms | 7 -> 4 | 5312 -> 8632 |
| 21 | 392.16 ms | 1458.80 ms | 1168.52 ms | 7 -> 4 | 5312 -> 5927.5 |

Candidate 21 within-block warm latency -19.90%, calls -42.86%; focused payload -31.33% versus Candidate 20 representation, but +11.59% versus serial because it supplies extra task criteria and candidates. Full focused remains 2.98x Lite in this small fixture. Serialized payload is not wire bytes or model tokens; independent Instant model A/B, production WAN latency, actual Android compilation, requirement coverage and semantic precision remain unmeasured. Kotlin reuse and deleteAccount bug fixtures assert ranked paths, previews, test naming and partial coverage; they are synthetic representative cases, not replays of confidential Jira tickets.

Auxiliary budgets: Candidate 20 added Legacy tool P95 misses +28.43 ms serial / +13.53 ms focused (target <=5 ms). Candidate 21 +12.64 ms serial / +5.41 ms focused, and focused total managed idle CPU 1.726% of one logical core (target <=1%). These small samples are not universal SLO results. Keep open for follow-up profiling.

## Verification / evidence

- Broad regression: 129 tests, 124 passed, 1 failed (generic package preview ranked above full deleteAccount identifier), 4 platform skips; corrected specificity tie-break, affected 19/19 passed. Final Candidate 21 compact regression 19/19 and no-quota regression passed.
- Candidate 20 and 21 installed authenticated MCP: 24 PASS scenarios each, including new retrieval/read-batch, older-provider rejection in integration, cross-account/traversal denial, real host crash/recovery, durable jobs and restart.
- 40/40 scripted coding workflows passed across both blocks; both teardown reports confirmed, fixtures removed, no retained benchmark agent/worker.
- Source commits `eb72538`, `012bf01`. Candidate 21 headless SHA256 `b6033cd384837cffb90688ad939412c0d28591e7b7dc534415368d90354bb697`; GUI SHA256 `139112adbc8c7ef6d460bd9a94980f28e32d91810284253eb9ae9b80fda7e07d`. Local unsigned artifacts installed with ephemeral fixture trust; production remains Candidate 18. No push, public release or Worker deploy.
- Raw evidence: `.workspace/p0-verification/instant20-regression.log`, `instant20-regression-r2.log`, `instant21-regression.log`, `instant20-installed-mcp.log`, `instant21-installed-mcp.log`, `instant20-mcp-performance.json`, `instant21-mcp-performance.json`.
- Reproduce with performance.mjs `--task-context-workflow --transport mcp --trials 5 --samples 20 --idle-ms 2000`; add `--reverse-full` for reverse order.
- Durable project Learn: `full-instant-first-task-workflow`. Keep REL-60 in-progress until remaining release/model-workload gates are verified.

## Candidate 23 — adaptive detail and review evidence

When negotiated `full.intelligence.task-context.expand` is available, caller may select `detail: "compact" | "expanded"` (candidate cap 6/12, related edge cap 3/6, default byte budget 12000/16000). Model-agnostic, optional; raw search/symbols/dependencies and regular context remain unchanged. Criterion anchors and nearby lexical control-flow hints are advisory, not verified requirement coverage. Post-change impact may report bounded `observedImportChanges` from matching revisions; absence is not proof of no change. Preserve constraints and validate actual callers before editing. See [recovery quality and runtime measurements](task-success.md#candidate-23--adaptive-criterion-review-and-recovery-2026-11-30). Native model-level non-regression remains unverified.
