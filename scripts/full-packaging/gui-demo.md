# Local GUI demo and acceptance checks

Run from the repository with a supported Full Node runtime (verification uses Node 24.22.1), installed repository dependencies, Git and PowerShell available, and a packaged Windows GUI candidate.

```powershell
node scripts/full-packaging/gui-demo.mjs "<gui-candidate-directory>" --runtime-root "<short-writable-directory>"
```

The harness creates a new loopback Worker, account, private home and fixture repository. It signs the supplied candidate with temporary test trust. It does not use a production Worker or existing user credentials. The printed ready record contains the repository path, artifact directory, command directory and report path. Keep that terminal open.

The default lifetime is 20 minutes; --minutes accepts 2–30. Full fixture jobs have a five-minute release deadline; the independent Core terminal phase has a three-minute deadline. The harness closes only its own processes and removes its own temporary directory at completion or explicit abort. Reports remain under .workspace/p0-verification unless --output selects another file.

## Start with real GUI actions

1. Use **New** to create task title **GUI live P0**, project **gui-live-p0**.
2. Use **Workspace**, choose **Code / Git → Isolated worktree**, paste the emitted repositoryPath and save.
3. Observe loading, success or error state in the window. Optional checks include an invalid path followed by Ctrl+A to replace it, Tab/Space navigation, compact/maximized layout and output line breaks.

The helper below writes UTF-8 control files safely and prints their bounded responses. Use the commandDirectory from the ready record:

```powershell
$guiDemoControl = "<emitted-command-directory>"
node scripts/full-packaging/gui-demo.mjs --control "$guiDemoControl" inspect
```

## Job and independent window lifecycle

Run each action with the same helper: node scripts/full-packaging/gui-demo.mjs --control "$guiDemoControl" ACTION.

| Action | Required observation or next step |
| --- | --- |
| start-cancel-job | Select the running job in the GUI, open Output, inspect the redacted synthetic access_token marker, then request cancellation in the GUI. |
| verify-cancelled | Requires the owned job to be durably cancelled with no live owner. |
| start-continuity-job | Starts an owned job behind a release gate. Select it in the GUI and confirm Running. |
| verify-window-closed | First close the GUI with Alt+F4. This check requires the same Core/host and a still-running job. It does not release the job. |
| reopen-gui | Runs a second, short-lived remote --full --plain command with the same private home. Requires a replacement GUI under the original Core, unchanged host epoch/connection and the job still running. Confirm the restored selection and Running/Output in the new window. |
| await-complete | Releases the owned job only after successful independent reopening, requires exit 0 without replay, and records evidence. Inspect the historical evidence in the GUI. |
| start-legacy-job | After the Full job finishes, starts an independent Core terminal while the GUI is connected. This phase does not overlap Full-owned terminal execution. |
| verify-legacy-window-closed | First close the GUI again. Requires the Core terminal still running and its control/read API still usable. |
| reopen-legacy-gui | Explicitly reopens a new GUI under the same Core/host while the independent terminal remains running. Confirm the GUI connects. |
| complete-legacy-job | Releases the independent terminal and requires exit 0 under the unchanged Core. |

A request made while the GUI is already alive acknowledges the existing window and creates no additional GUI. It does not claim to bring the window to the foreground.

## Additional GUI cases

After the lifecycle checks, create **GUI artifact P0**, project **gui-artifact-p0** in the GUI. Choose **Artifact task**, enter the emitted artifactDirectoryPath and save. Run verify-artifact-gui to check the actual acknowledged binding.

Run seed-navigation to create 36 additional test sessions, then inspect both pages, search on the current page and navigate the long list with the keyboard. The selected session remains explicit when changing pages.

The optional restart-runtime action restarts the entire CLI only after both jobs finish and verifies persisted evidence/selection. It is a separate durability check and does not satisfy independent GUI reopening.

## Explicit choice between duplicate titles

For a focused acceptance run without repeating the job lifecycle, add --scenario selection:

```powershell
node scripts/full-packaging/gui-demo.mjs "<gui-candidate-directory>" --scenario selection --runtime-root "<short-writable-directory>"
```

Use seed-selection through the control helper. It creates two actual same-title/project sessions through authenticated MCP, verifies an ambiguous hint returns both candidates without choosing, and runs a short unassigned Core terminal. The response prints both full IDs, expectedResumeTaskId and sharedPath.

1. Refresh the GUI, select the exact expectedResumeTaskId by its row hint and full ID in details, then click **Resume**.
2. Run verify-selection. It checks the account-scoped selection file and the native GUI's durable request receipt for that exact session. The alternative receives no resume; the unassigned terminal creates no job, history, workspace or binding in either session.
3. Create **GUI shared P0**, project **gui-duplicate-p0**, in the GUI. Choose **Code / Git → Shared checkout**. Paste repositoryPath and sharedPath from the fixture and save.
4. Run verify-shared-gui. It checks the durable shared binding, a scoped read through the real Core, and that both duplicate tasks remain unchanged.
5. Finish with **ambiguous-selection,shared-workspace,unassigned-isolation** as observations. This focused report makes no claim about the omitted lifecycle phases.

The same three selection actions may also run in a full demo before seed-navigation. If started, the full finish gate requires the selection checks and observations as well.

## Deterministic native rendering states

```powershell
node scripts/full-packaging/native-state-smoke.mjs "<chat-relay-full-desktop.exe>" --output .workspace/p0-verification/native-state-smoke.json
```

This separate fixture launches the actual native binary and its authenticated presentation endpoint with synthetic snapshots and command results. It drives only its own HWND controls with bounded Windows messages; no foreground desktop or physical input is required. It reads the real control text, row selection and enabled state. No extra npm dependencies or production credentials are needed.

Coverage includes duplicate IDs with overlapping prefixes/suffixes, explicit selection, accepted/running/cancel-requested/failed/unknown states, stale index/history, offline versus read-only versus denied access, failed save with retained input, redacted bounded output and pruning gaps, UTF-16 display truncation, and responses from an old selection. The fixture exits the window normally and tears down its private endpoint and files.

These results prove native rendering and fencing for deterministic provider inputs. They supplement actual Core integration and broker authorization tests; they do not pretend to crash real jobs, fill the disk, revoke a real account or run another operating system.

## Read-only Windows accessibility checks

While the window is stable, inspect the actual OS UI Automation properties with the GUI PID emitted by the fixture or its reopen response:

```powershell
powershell.exe -NoProfile -NonInteractive -File scripts/full-packaging/native-accessibility.ps1 -GuiProcessId <gui-pid> -Phase dashboard -DetailTab Evidence -OutputPath .workspace/p0-verification/gui-uia-evidence.json
```

Use `-Phase create`, `workspace-isolated`, `workspace-main`, `workspace-shared`, or `workspace-artifact` while the corresponding form is visible. The dashboard accepts Activity, Changes, Output or Evidence as DetailTab. The check verifies explicit names, control types, keyboard focusability of enabled controls, and the stock Value/Text patterns. It registers the existing Windows client-side providers only in the inspecting process and records lengths instead of editable values or output text. It does not change OS settings or substitute for listening with a screen reader.

The native IPC smoke also runs the dashboard check. In a live GUI run, inspect both uses of Project/Base, switch workspace kinds without losing keyboard focus, and confirm repository → Base → Save follows the visible Tab order.

## Finish and teardown

Only report observations you actually made. The required observation names are shown below. Optional names are empty, save-failure, keyboard, paging, search, redaction, maximized-layout and artifact.

```powershell
node scripts/full-packaging/gui-demo.mjs --control "$guiDemoControl" finish "create,bind,running,output,cancel,normal-close,reopened-active,restored-selection,evidence,legacy-reopened"
```

To stop an incomplete demo, use abort through the same helper or Ctrl+C in the main harness terminal. An aborted report is not a passing QA result. If cleanup fails, the report identifies the retained temporary directory and the failed ownership/process check.

The report distinguishes automated Core/store/process assertions from explicit desktop observations. This harness does not establish production signing, screen-reader compatibility, other operating-system support or the total Full process-tree memory budget.
