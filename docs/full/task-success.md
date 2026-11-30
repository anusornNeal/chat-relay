# Task success quality proxy — Candidate 21 (2026-11-30)

## Result

Actual independent local model requests, not simulated model output. Qwen 3.5 4B (Ollama, digest `2a654d98e6fba55d452b7043684e9b57a947e393bbffa62485a7aac05ee4eefd`), thinking disabled, temperature 0.2, top_p 0.9, context 8192, output limit 192. Four synthetic Android-inspired JavaScript scenarios, two paired seeds (101, 202), both arms alternate order. Both receive identical task text, hidden acceptance/regression checks, patch alternatives for visible files and a four-file read budget. Lite uses actual git grep/path ranking, Full uses Candidate 21 actual local index, graph and taskFocus ranking. Full hints include advisory relationships. Model chooses from shuffled trusted authored patches; no model-generated code or commands execute. Fresh independent context each request; no correction loop or hidden-test feedback.

| Metric | Lite | Full |
| --- | ---: | ---: |
| All checks passed, first attempt | 1/8 (12.5%) | 3/8 (37.5%) |
| Required target files retrieved | 6/8 | 8/8 |
| Acceptance checks | 12/24 (50%) | 18/24 (75%) |
| Regression checks | 37/48 (77.08%) | 39/48 (81.25%) |
| Invalid/unavailable choices | 2/8 | 0/8 |
| Median actual prompt tokens | 807.5 | 966 |
| Median actual output tokens | 26.5 | 20 |
| Median model request wall time | 48,351.53 ms | 43,281.77 ms |

Paired outcomes: both passed 1, Full only 2, Lite only 0, both failed 5, incomplete 0. Observed difference +25 percentage points, not a generalizable probability or statistically conclusive improvement. Local model wall times varied substantially and are not controlled production E2E latency. Full prompt tokens increased 19.6%; output tokens decreased 24.5%.

| Scenario | Lite success | Full success | Observed failure pattern |
| --- | ---: | ---: | --- |
| Feature: reuse shared TodoRouter | 0/2 | 0/2 | Lite missed Home target and selected unavailable IDs; Full selected correct Home patch plus unrelated preview patch twice. |
| Bug: delete account without contractor position | 1/2 | 1/2 | Both removed cancel protection in seed 101, both fixed correctly in seed 202. |
| Bug: return to calendar origin | 0/2 | 2/2 | Full selected shared navigation fix; Lite bypassed caller or edited legacy and failed scope/fallback. |
| Multi-card: shared TodoKinds + Home reuse | 0/2 | 0/2 | Both modified legacy mapping; Full also duplicated Home mapping or missed Home reuse. |

Oracle controls: all four unchanged fixtures fail and four references pass (36 checks total); all 21 authored decoys rejected when substituted into reference solution. 16/16 model requests completed, no incomplete pair, terminal exit 0; fixtures removed and model unloaded. Raw JSON: `.workspace/p0-verification/task-success-qwen4b.json`. Candidate source HEAD `5def9e7`; harness was untracked when executed, subsequently committed unchanged. Source and fixture hashes plus model digest recorded in raw evidence.

## Implications and next quality gates

Improve ranking of active consumers and actual shared implementation versus legacy/preview duplicates, based on observed import/entry evidence rather than filenames alone. Distinguish implementation candidates from consumer/regression-only references. Make scope and preserve constraints salient without overloading the prompt; use explicit multi-card dependency and completion checks. Add adversarial duplicate-declaration and cancellation/fallback fixtures; keep evidence honest where graph is partial. Evaluate against held-out scenarios, not just tune to these four fixtures.

This is a small controlled patch-selection proxy: not a free-form agent coding test, real Jira or Android build, actual ChatGPT Instant A/B, or authenticated Worker/MCP E2E workflow. Lite is one bounded retrieval policy, not every possible strategy. Native Instant trials, first-pass and recovery-adjusted success rates, independent task coverage and real Android regression builds remain open. No production implementation/deployment changes in this benchmark.

Reproduce with pinned Node 24.22.1, installed local Ollama model and repo dependencies: `node scripts/full-packaging/task-success.mjs --model qwen3.5:4b --repetitions 2 --output .workspace/p0-verification/task-success-qwen4b.json`. Use `--check-only` for oracle and retrieval checks without model inference.

## Candidate 22 — scope-aware retrieval follow-up (2026-11-30)

Implementation `ec113ea`: prefer exact task identifiers and current graph-backed non-reference import candidates; distinguish likely implementation/imported candidates, related source, comparison/test references and explicitly named reference sources. Count distinct non-reference importers capped at 3, excluding wildcard/ambiguous/stale import observations. Prefer non-reference links. When current graph evidence and a plausible primary candidate exist, defer reference paths from the default read shortlist, report bounded deferred path metadata and exact count, preserve explicitly named sources and recorded changed paths for review. Fall back when no plausible primary/current graph exists. Source-set/name hints and imports never establish runtime use, dead code, edit permission or proof of root cause. Compact guidance emphasizes live caller trace, minimal scope, every criterion/card and preserve constraints. No ACL, workspace authority, or delivery protocol changes.

### Matched follow-up model results

Same four synthetic tasks, fixture source hashes, Qwen 3.5 4B model digest, settings, seeds 101/202, option menu and read budget (max four). Compare eight new independent Full-only requests against eight prior Full requests and historical eight Lite requests from the previous block. New Full prompt includes actual taskFocus role/deferred/guidance metadata; pre-authored patch choices remain restricted to retrieved files. Old and new runs occurred separately, not randomized interleaving; model/host latency not comparable. This is a constrained patch-selection proxy, not a held-out model evaluation, actual GPT-6.2 Instant or unrestricted coding agent.

| Metric | Lite (prior) | Full 21 (prior) | Full 22 |
| --- | ---: | ---: | ---: |
| First-attempt task success | 1/8 | 3/8 | 6/8 (75%) |
| Required files found | 6/8 | 8/8 | 8/8 |
| Acceptance checks | 12/24 | 18/24 | 20/24 |
| Regression checks | 37/48 | 39/48 | 47/48 |
| Invalid output | 2/8 | 0/8 | 0/8 |
| Retrieved files per task/seed | 4 | 4 | 3 |
| Median actual prompt tokens | 807.5 | 966 | 1015 |
| Median actual output tokens | 26.5 | 20 | 20 |

Full 21 -> 22: +37.5 percentage points success, 3 improved paired cases, 3 both passed, 0 regressed, 2 both failed. 25% fewer files read; median prompt tokens +5.1% despite fewer files, due to added guidance/evidence. Median model wall 43281.77 -> 45575.11ms in separate runs, no new controlled whole-task latency claim. Actual previous Lite/Full observations are retained rather than silently replaced.

| Task | Full 21 | Full 22 | Remaining issue |
| --- | ---: | ---: | --- |
| Feature reuse | 0/2 | 2/2 | No unrelated preview edits in either new trial. |
| Account delete | 1/2 | 1/2 | Seed 101 removes cancel protection. |
| Calendar origin | 2/2 | 2/2 | Preserved behavior. |
| Multi-card shared mapping | 0/2 | 1/2 | Seed 101 chooses partial shared mapping and a legacy import, missing four acceptance checks. |

All 4 oracle references passed, 4 unchanged failed, 21 decoys rejected; 8/8 model trials completed, cleanup and model unload confirmed. New source HEAD clean `ec113ea633f2c4b23b208e04a30c16aaebf98d23`. Raw evidence: `.workspace/p0-verification/task-success-qwen4b-r2.json`, `task-success-qwen4b-comparison22.json`. Reproduce Full-only with `node scripts/full-packaging/task-success.mjs --model qwen3.5:4b --arms full --repetitions 2 --output .workspace/p0-verification/task-success-qwen4b-r2.json`; default remains both arms. New Kotlin/TS receipt/invoice/bill regression fixtures were not used in the previous model benchmark, but they are deterministic retrieval checks rather than independent held-out model tasks.

### Verification

Broad regression 132 tests: 127 passed, 1 failed, 4 platform skips. The failure was an overly prescriptive assertion forcing a shared mapper before an explicitly requested consumer even though both were legitimate candidates. Corrected assertion to require both legitimate paths, actual import evidence and deferred duplicate, not a fixed relative ordering. Targeted rerun 22/22 and no-quota passed. Additional coverage: named/actually imported legacy retained, ambiguous/wildcard/stale edges do not promote, no-current-graph fallback, actual scoped batch pack and budget/ACL. Candidate 22 headless and GUI packages built from clean source with existing unchanged native binary; unsigned local artifacts, authenticated installed MCP smoke 24/24 scenarios passed using fixture trust, including native job recovery and restart. Headless SHA256 `362ad7a8477cd241525fe536256ec672881836df330eea004b48de82530f38a0`; GUI `39cd4d5788bd47481410df7615cf15d1e3ad185f26c2ef4b1ba5f02c839f6946`. Logs `instant22-regression.log`, `instant22-regression-r2.log`, `instant22-installed-mcp.log`.

Next quality gates: requirement-to-check coverage and preservation of cancellation/fallback contracts, multi-card import/consumer consistency, independent held-out free-form coding tasks, actual Instant A/B and recovery-adjusted success. Compare both first-attempt and final outcome; no claim of generalized 75% success. Production remains Candidate 18; no deployment/push/publication and no new latency measurement for this candidate. REL-60 remains in-progress.
