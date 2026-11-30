# First Full demo — Windows x64 headless

Status: local functional preview verified, not production release. GUI and memory optimization intentionally deferred.

## Reproduce the installed-candidate journey

From the REL-60 worktree, use supported Node.js (tested 24.22.1), Git, installed Core dependencies and the candidate built during verification. The following paths refer to the local development machine. Keep Node on PATH for the native test command.

```powershell
$node = (Resolve-Path '../../builds/rel60-node24/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path $node) + ';' + $env:Path
& $node scripts/full-packaging/remote-smoke.mjs '../../builds/rel60-candidate-check/0.0.0-candidate.7.headless-win32-x64'
```

For a fresh build, run `scripts/full-packaging/pack.mjs` with a new candidate version and output directory (see `release/full/README.md`); never overwrite an existing candidate. Building a native Windows helper requires Rust. The tested candidate.7 archive is 25647104 bytes, SHA-256 `bb99826eeac9a250d5706f57e18cb647cd5a49d0833f8617b32a080ea705c1cf`. It was packaged from the staged integration worktree before the final commit. It is an unsigned candidate; the demo uses temporary signing trust, local loopback Worker, disposable identity/config/repository and clean shutdown. It does not modify a real user repository or production Worker.

## Demonstration sequence

1. Create an explicit Full task session and isolated Git worktree; authenticate every request. The main fixture checkout stays unchanged.
2. Refresh intelligence, find the symbol/dependency, compose and acknowledge context. Apply the exact edit changing `relayValue()` from 1 to 2.
3. Declare the requirement and automated check `node --test src.verify.test.mjs; exit $LASTEXITCODE`, with `src.ts` and `src.verify.test.mjs` as relevant inputs. Mark implementation/static review readiness explicitly. Reject an unready plan or mismatching action. No automatic build.
4. Start the native job with `verificationCheckId`, wait for confirmed terminal outcome, record the evidence by jobId and current task revision, then assess. The actual Node assertion must pass. Unrelated edit preserves the check result; relevant edit stales it. A real assertion failure is recorded as fail; newer unrecorded execution prevents an old pass from masking it. Mutation during an otherwise successful check yields unknown. Restore and recheck.
5. Inspect diagnostics with `full.diagnostics.snapshot`: task, blockers, durable jobs/claims, live reservations and bounded measured activity. Verify a foreign account cannot access the session. Cancel a long job and verify the whole tree stops before claim release.
6. Restart the actual runner. Resume from the same durable session and workspace using another context consumer. Verify plan/evidence remain, `checks-passed` is restored for current declared inputs, unresolved claims are zero and the disposable diagnostic cursor signals a gap.

## Observed verification

Full 110/110 (16.725 s), targeted Core 67/67 (2.777 s), no-quota 1/1, Worker dry-run, Lite isolation and signed-fixture closure all passed. Installed-candidate remote smoke exited 0 on Windows x64. The smoke calls the new operations via authenticated local Worker; MCP session snapshot authorization is tested separately. This is not a live test against the current production ChatGPT connector. Interactive use from that connector requires an approved development connection or deployment. The native containment guarantee is process-tree ownership, not filesystem sandboxing. Evidence covers declared input observations, not semantic correctness, full toolchain state, visual/manual QA or release approval.
