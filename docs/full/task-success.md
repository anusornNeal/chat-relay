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
