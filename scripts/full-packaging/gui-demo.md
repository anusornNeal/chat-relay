# Windows Full monitor demo

ChatGPT/MCP is the task operator. GUI only displays agent health, task selection, job output, changes, evidence, and local Agent Quit.

Use a fresh local GUI candidate (disposable loopback Worker and test signing, not production):

```powershell
node scripts/full-packaging/gui-demo.mjs <candidate> --runtime-root ../../builds --automated-monitor
```

The automated fixture creates an isolated session through authenticated MCP, selects it in the real monitor, starts and cancels a job through MCP, checks redacted output, hides and restores the same GUI while Full and independent Core jobs continue, checks evidence, and confirms Agent Quit. It checks native controls, not subjective visual quality.

For interactive observation omit `--automated-monitor`. Use the emitted command directory with `node scripts/full-packaging/gui-demo.mjs --control <directory> <action>`. Run inspect to create/bind through MCP, select the session, start-cancel-job, view Output, verify-cancelled (MCP cancellation), start-continuity-job, X to hide, verify-window-closed, reopen-gui, await-complete, start-legacy-job, X, verify-legacy-window-closed, reopen-legacy-gui, complete-legacy-job. Finish with `finish mcp-task,workspace-visible,running,output,cancelled,hidden-active,reopened-active,restored-selection,evidence,legacy-reopened` only after those observations. Use abort for cleanup if needed.

Windows x64 first; macOS second; Linux last. Performance optimization is deferred. No production connector or signing is activated.
