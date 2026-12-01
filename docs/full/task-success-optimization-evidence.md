# REL-60 — Task Success Optimization Evidence (local candidate)

Date: 2026-12-01. Status: **candidate, not published or rolled out**.

## Changes

- The bounded task-focus keyword shortlist now allocates up to 12 of its unchanged 24 keyword slots across **early and late acceptance criteria** instead of exhausting its budget on a long title or first criterion. Criterion text remains essential and verbatim in the user context; candidate ranking is still lexical/advisory.
- Shortened `full_session` MCP description and included a concrete `agentId` / `taskSessionId` call shape, output caveats and safe error/verification guidance. No authorization, API schema or server routing behavior was changed.
- Added regression for long early criteria and 32-requirement tasks; preserved existing deterministic ranking, byte budgets and cancellation/error caveats.

## Local Qwen 3.5 4B results

Synthetic preauthored-patch task selection, `think:false`, seed 101/202/303, `recovery` suite (four scenarios), one public-feedback recovery maximum. All arms use the same settings and task revision; this is **not autonomous coding** or GPT-6 Luna/Instant.

| Full arm | Trials | Final task success | First pass | Acceptance | Regression | Median elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline `fc1a527` | 12 | **8/12** | 6/12 | 39/42 | 62/69 | 2296 ms |
| Bounded/criteria candidate | 12 | **9/12** | 6/12 | 39/42 | 65/69 | 2114 ms |

The +1/12 final pass is a small directional observation, **not proof of higher model success**. Neither arm solved all recovery scenarios. Both found all necessary files. The four-trial supplementary run measured 3/4 final for both Lite and new Full; former prior candidate Full had 1/4 in a different run.

Evidence:
- `.workspace/benchmarks/rel60-original-context/.workspace/p0-verification/qwen-r6-baseline.json`
- `.workspace/worktrees/REL-60-improve/.workspace/p0-verification/qwen-r6-balanced.json`
- `.workspace/worktrees/REL-60-improve/.workspace/p0-verification/task-success-qwen4b-r5-balanced-criteria.json`

## Luna Low free-form coding result

Controlled historical terminal replay/lifecycle fix: unchanged reference source passes 1/9 acceptance and 7/7 baseline regressions; actual reference fix passes 9/9 and 7/7. Independent source snapshots, authenticated local fixture Worker, `gpt-6-luna`, reasoning `low`, Codex CLI 0.172.0, `--ignore-user-config --approve-for-me --disable apps --disable plugins`, up to five minutes each.

- Native control: observed 4/9 acceptance, 7/7 regression, timed out at 300s on latest clean-settings trial; another earlier trial got 6/9, demonstrating variance.
- Lite: 1/9 acceptance, 7/7 regression, 281s, 40 MCP calls, source modified but task incomplete.
- Full baseline/optimized **context-only** (genuine Full context pack, native editing tools): 4/9 / 2/9 acceptance, 7/7 regression each. This measures context utility, **not Full MCP effectiveness**.
- Latest Full **MCP path** on new headless package: controlled runs yielded 3/9, 1/9 and 5/9 acceptance with 7/7 regression, none successful as a full task. At least one timed out. **Do not interpret these as valid Full vs Lite Task Success A/B**: `full.intelligence.refresh` returned `full_unavailable` inside long Codex workflows, while the same method succeeded in direct fixture RPC and one-off Codex MCP probes. Correct agent/session IDs were confirmed from config and SQLite; failing payload had expected fields, a 123-character query and five criteria of 116–182 characters. The Full runtime also served requests after 35s and 70s idle. The intermittent failure remains **unexplained**, not corrected, and the full quality gate stays open.

Evidence:
- `.workspace/benchmarks/luna-real-lzgUFZ/report.json` and `optimized-model.json`
- `.workspace/benchmarks/luna-real-uOL8Tf/report.json`
- `.workspace/benchmarks/luna-real-zOtQHP/report.json`
- `.workspace/benchmarks/luna-real-LxLqi4/report.json` (single Codex Full call succeeded)
- `.workspace/benchmarks/luna-real-MoHZBK/report.json` (idle RPC succeeded)

The historical acceptance tests are reference-derived and are **not an independent hidden holdout**. In all completed runs, secrets were removed and the owned fixture processes stopped; do not equate these results with native GPT-6 Instant or High performance.

## QA and release boundary

- Context and task-focus regressions: 25/25 passed (including the new late-criterion test).
- Local Wrangler `deploy --dry-run` bundled Worker and dashboard successfully (no deployment).
- Headless unsigned candidate built from the working branch successfully; this is test-only, not a signed release.
- Product remains on `feat/REL-60-optimization`; no merge/push/publish or running-agent replacement has been authorized by this optimization request.
- Future acceptance: diagnose Core Full availability through an instrumented *authorized* fixture and repeated independent **free-form coding** tasks, then paired Instant/High comparison. Do not auto-replay unknown effects, mask `full_unavailable` or claim success on the basis of candidate discovery or one seed.
