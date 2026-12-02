# Chat Relay

Remote MCP relay that lets ChatGPT work with your local computer through a Cloudflare-hosted relay. Use Lite for fast, general-purpose remote tools or [Full](#lite-or-full) for task-aware coding, managed execution, and a native activity monitor.

**Dashboard:** https://chat-relay.anusorn-hank.workers.dev/

**Learn Baseline:** See [scope, writing format, and safe agent environment guidance](docs/learn-baseline.md).

**Learn Usage Ranking:** See [receipt semantics, scoring and Cloudflare resource cost](docs/learn-usage-ranking.md).

**Shared Learn Groups:** See [group setup, roles, approval flow and resource limits](docs/shared-learn.md).

**Release:** [v2.2.0](https://github.com/anusornNeal/chat-relay/releases/tag/v2.2.0) introduces Adaptive Full Routing. Official Full GUI and headless builds are available for Windows x64; Lite remains the default. Linux desktop control is not implemented.

## Quick start

There are two parts:

1. Connect ChatGPT to the relay.
2. Run the local agent on the computer you want ChatGPT to access.

### 1. Connect to ChatGPT

Add the production MCP server to ChatGPT:

```text
https://chat-relay.anusorn-hank.workers.dev/mcp
```

Complete the OAuth sign-in when ChatGPT opens the authorization flow.

ChatGPT MCP should connect to the plain `/mcp` endpoint. The legacy `/mcp?key=<USER_TOKEN>` flow remains available only during migration and should not be used for new connections.

ChatGPT connects to the cloud relay. To actually access files, terminal, processes, or desktop controls on a computer, that computer must also be running the local agent below.

### 2. Run the local agent with `npx`

Requirements: Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+. Node.js 24 LTS is recommended.

From any directory:

```bash
npx @anusornneal/chat-relay@latest remote
```

On the first run, Chat Relay opens browser-based device authorization. Choose **Continue with Google and authorize computer**, sign in with the same Google account used for the ChatGPT connector, then return to the terminal. Device sign-in requires configured Google OAuth and does not accept a local username/password.

The CLI saves the device credentials in your user profile using Windows DPAPI or macOS Keychain when available (with a permission-restricted file fallback), so later you can reconnect with the same command:

```bash
npx @anusornneal/chat-relay@latest remote
```

Enable desktop screenshot, mouse, and keyboard access:

```bash
npx @anusornneal/chat-relay@latest remote --desktop
```

Limit filesystem access to a specific root:

```bash
npx @anusornneal/chat-relay@latest remote --root "C:\Users\you\Projects"
```

## Lite or Full?

Full is an optional extension of the same local agent, not a separate relay, account, or coding model. Choose Lite for lightweight remote access, or Full for longer coding tasks, durable execution context, and a native activity monitor.

| Capability | Lite | Full |
| --- | --- | --- |
| Files, terminal, processes, Learn, and optional desktop control | Yes | Yes |
| Batched tools and compact terminal output | Yes | Yes |
| Durable task sessions and checkpoints | — | Yes |
| Shared or explicitly isolated Git workspaces | — | Yes |
| Task-focused Code Intelligence, symbol and dependency navigation | — | Yes |
| Managed jobs and structured verification | — | Yes |
| Native activity monitor with changes, output, and evidence | — | GUI mode |

**Official Full builds are currently available for Windows x64.** Lite remains the default on supported Node.js platforms; it does not download or start the Full runtime. Full headless provides the same coding and session capabilities without the desktop monitor.

### Start Full

Use the same ChatGPT connection and device login from Quick Start.

```bash
# Full with native desktop monitor (Windows x64)
npx @anusornneal/chat-relay@latest remote --full

# Full without the GUI
npx @anusornneal/chat-relay@latest remote --full --headless
```

If an agent is already running, finish active work, drain and stop the existing runner before changing modes or versions. Repeating the same Full GUI command can reopen its existing monitor without starting a second agent. Closing the window to the system tray does not stop the agent or its jobs.

Full downloads only the required, exact-version artifact from the matching [GitHub Release](https://github.com/anusornNeal/chat-relay/releases). The Core package includes a release-specific Ed25519 public key; the manifest and archive are verified before local activation and reuse. There is no separate installer or release configuration for official builds. Existing login and compatible session data are retained. An unavailable or incompatible Full artifact fails explicitly rather than silently starting Lite. Manifest signing is not OS code signing.

### Full capabilities

- **Sessions and workspaces.** With reliable conversation identity, authorized ordinary tool activity is grouped automatically into durable local sessions. A session is not a worktree. Bind a project lazily to its existing registered Git checkout; create an isolated worktree only when explicitly requested. Unattributed activity is not guessed into a session.
- **Code Intelligence.** Retrieve bounded, revision-aware implementation candidates, declarations, source previews, imports, consumers, and impact hints. Batch-read live files and make scoped edits. Code Intelligence is local, not a local LLM or a compiler: candidates are navigation evidence, not proof of a root cause or semantic correctness. See [language support and limitations](docs/full/language-support.md).
- **Managed execution.** Run jobs in a bound workspace with durable identity, bounded output, cancellation and recovery. Supported native containment protects job lifecycle; it is not a filesystem sandbox.
- **Structured verification.** Declare requirements and relevant checks, execute a final test batch, record observed job evidence, and assess freshness against the relevant inputs. A successful command exit alone does not prove every acceptance criterion.
- **Native activity monitor.** View active and idle sessions, operation names, agent uptime, tool calls, file changes, commit subjects, available Learn change details, output, and evidence. Inspect recorded diffs in a resizable slide-in pane with horizontal and vertical scrolling. Monitor history and previews are bounded and local; this is not a complete audit log. Durable Full job and verification records are distinct from transient activity previews.

### Adaptive coding workflow (v2.2.0+)

Full is designed to help coding agents discover relevant code and complete complex tasks with fewer unnecessary round trips, including Instant-class models. It does not replace model reasoning or force a fixed workflow.

| Task | Recommended route |
| --- | --- |
| Read a file, make a tiny edit, or run a simple command | Existing Lite/legacy tools, even when Full is running |
| Implement a feature, investigate a multi-file bug, or refactor a module | Full preparation, scoped source retrieval and edits |
| Review cross-module effects | Dependency and impact analysis as needed |
| Run the final build and regression checks | Managed jobs and structured verification where appropriate |

The existing `learn_prepare` tool can accept `codingComplexity: "simple" | "complex"` and return advisory `codingRoute` guidance. It does not run code, create a workspace, or make additional agent lookups just to recommend a route.

For a capable agent advertising `full.coding.prepare`, a single `full_session` call composes session preparation, existing-workspace binding, and task-focused intelligence retrieval. Previously these could require three separate calls.

Example MCP tool arguments (replace the agent ID, path and requirements with the actual task):

```json
{
  "agentId": "selected-agent",
  "operation": "full.coding.prepare",
  "input": {
    "repoPath": "C:\\Projects\\app",
    "taskContext": {
      "consumerId": "coding-task",
      "phase": "implement",
      "query": "Reuse the existing account deletion API",
      "requirements": ["Preserve the existing navigation behavior"]
    }
  }
}
```

The Worker reuses a reliable authenticated conversation identity when no explicit task identity is supplied. Otherwise provide a stable `idempotencyKey` to create/reuse a task or an existing `taskSessionId` to resume it. Omit `repoPath` only when reusing an explicitly identified ready workspace. The operation requires read/write access; allowed roots and existing binding checks still apply. Supply the absolute path of the exact registered checkout (including user-created worktrees under `.workspace/worktrees`). Optional `expectedBranch` and `expectedHead` (full commit hash) reject mismatches before binding or indexing. Full-owned isolated worktrees remain reserved for their owning task. If a session is bound to the wrong checkout, create a fresh task session rather than silently rebinding it.

After preparation, reuse the returned session ID:

1. Inspect live source with `full.workspace.read` (including bounded batch reads) and expand intelligence only when needed.
2. Apply scoped edits with `full.workspace.edit`, then inspect affected paths and preserved behavior.
3. Use `full.job.start` / `full.job.read` and `full.verification.plan` / `record` / `assess` for relevant final checks.

A partial preparation failure reports its blocked stage and preserves confirmed earlier progress. Older Full agents can use the separate session, workspace and intelligence calls. Lite remains available for simple work; do not replay uncertain effects.

### Upgrade and compatibility

For v2.2.0 coding guidance and preparation, use a compatible local Core/Full release and updated Worker/MCP catalog. Check the agent's advertised capabilities via `list_agents`; reconnect or refresh the ChatGPT connector if it still exposes older tool definitions. Full operations are explicitly selected by the model, not automatically imposed on every legacy call. Per-operation local usage statistics measure actual executed Full requests, not feature availability.

See [Full architecture](docs/full/architecture.md) and [task-focused retrieval design and benchmark limitations](docs/full/instant-first.md). Local performance measurements are not guarantees of end-to-end model latency or task success.

## Self-hosting on your own Cloudflare account

A Git clone includes source and deployment templates, not Cloudflare resources, accounts, secrets, or existing data. The default `wrangler.jsonc` contains no production URL or Google OAuth client ID.

1. Create your own Cloudflare account and Google OAuth Web application. Register `https://YOUR-WORKER.workers.dev/admin/google/callback` as an authorized redirect URI.
2. Copy `wrangler.selfhost.example.jsonc` to `wrangler.selfhost.jsonc`, and update `PUBLIC_BASE_URL`, `GOOGLE_CLIENT_ID` and Worker name.
3. Supply Worker secrets using `npx wrangler secret put SECRET_NAME --config wrangler.selfhost.jsonc` for `ADMIN_TOKEN`, `AGENT_TOKEN`, `CALLER_TOKEN`, and `GOOGLE_CLIENT_SECRET`. Never commit values.
4. Run `npm run deploy:selfhost`. Missing values or the original hosted production URL are rejected.
5. Connect ChatGPT to `https://YOUR-WORKER.workers.dev/mcp`, then connect an agent using `npx @anusornneal/chat-relay@latest remote --relay https://YOUR-WORKER.workers.dev`.

The CLI's no-argument mode remains connected to the hosted service for existing users. Setting `--relay` explicitly changes the target (and triggers sign-in if it differs). Administrative scripts require `RELAY_URL` to be explicitly configured. The hosted production deployment uses `wrangler.production.jsonc` and is only enabled through an explicit CI deployment flag.

## `npx` commands

| Command | What it does |
| --- | --- |
| `npx @anusornneal/chat-relay@latest remote` | Starts Lite with the allowed files, terminal, process, and other remote tools. |
| `npx @anusornneal/chat-relay@latest remote --full` | Starts Full with the native activity monitor (Windows x64). |
| `npx @anusornneal/chat-relay@latest remote --full --headless` | Starts Full without the GUI (Windows x64). |
| `npx @anusornneal/chat-relay@latest remote --desktop` | Starts the agent with desktop screenshot/input support enabled. Desktop permissions must also be granted by the relay. |
| `npx @anusornneal/chat-relay@latest login` | Signs in and registers this computer without starting the long-running agent. |
| `npx @anusornneal/chat-relay@latest login --force` | Forces a fresh sign-in and device authorization. Useful when credentials were revoked or need to be replaced. |
| `npx @anusornneal/chat-relay@latest status` | Shows the signed-in account, device, relay URL, online state, scopes, agent version, protocol compatibility, lifecycle state, allowed roots, and desktop state. |
| `npx @anusornneal/chat-relay@latest drain` | Stops accepting new long-running work so active work can finish before a restart. |
| `npx @anusornneal/chat-relay@latest resume` | Cancels drain mode and resumes normal work admission. |
| `npx @anusornneal/chat-relay@latest restart` | Restarts the local agent after drain has completed and the agent is ready to restart. |
| `npx @anusornneal/chat-relay@latest upgrade` | After drain has completed, hands off the local agent to `@anusornneal/chat-relay@latest` and reconnects with the saved configuration. |
| `npx @anusornneal/chat-relay@latest logout` | Revokes this computer login and removes its local credentials. |
| `npx @anusornneal/chat-relay@latest help` | Shows CLI usage and available options. |

Useful options:

```text
--root <path>       Allowed filesystem root. Use semicolons for multiple roots.
--name <name>       Computer display name.
--agent-id <id>     Stable agent identifier.
--full              Enable the optional Full runtime and its native monitor.
--headless          Run Full without the GUI (requires --full).
--desktop           Enable remote desktop screenshot/input access.
--no-desktop        Disable desktop access.
--no-open           Do not open the login browser automatically.
--force             Force a new login.
--relay <url>       Use another Chat Relay deployment.
```

## What ChatGPT can access

Depending on the device grants and local configuration, Chat Relay can expose:

- Filesystem operations inside configured allowed roots.
- Terminal commands and persistent terminal sessions. Short stateless commands automatically reuse a cross-platform shell pool; stateful commands fall back to isolated execution.
- Process inspection and termination.
- Windows/macOS screenshots, mouse input, and keyboard input when desktop access is explicitly enabled.
- Multiple computers under one account, with per-device routing and permissions.
- Agent lifecycle control from ChatGPT with process permission: inspect status, drain/resume, restart, and safely hand off to the latest published package.
- Batched filesystem, terminal, and desktop operations to reduce remote round trips.

Desktop access is opt-in. Linux desktop control is not currently implemented.
An optional headless accessibility adapter is described in
[Desktop Accessibility](docs/DESKTOP_ACCESSIBILITY.md). It is disabled by
default and requires a separately installed native CLI.

## How it works

```text
ChatGPT
   |
   | Streamable HTTP MCP + OAuth
   v
Cloudflare Worker
   |
   +-- Registry Durable Object
   |
   +-- Relay Durable Object
           |
           | WebSocket
           v
      Local Agent
      - files
      - terminal
      - processes
      - desktop
```

ChatGPT talks only to the cloud MCP endpoint. The local computer opens the outbound WebSocket connection to the relay.

## Security model

- ChatGPT MCP authentication uses OAuth 2.1 authorization code flow with PKCE.
- Local computers use browser/device authorization; raw agent tokens do not need to be copied manually.
- Filesystem access is constrained to configured allowed roots.
- Access is scope-based: read, write, terminal, process, desktop read, and desktop control can be granted separately.
- Desktop access is disabled by default.
- Stored credentials are hashed server-side where applicable.
- Local user and agent tokens are kept outside `config.json`; Windows uses user-bound DPAPI and macOS uses Keychain when available.
- Persisted usage/audit telemetry is metadata-only and excludes commands, file contents, screenshots, clipboard contents, and credentials.

Chat Relay is currently intended for small trusted teams rather than an enterprise zero-trust control plane.

## Local configuration

Default CLI config locations:

- Windows: `%LOCALAPPDATA%\chat-relay\config.json`
- macOS/Linux: `$XDG_CONFIG_HOME/chat-relay/config.json` or `~/.config/chat-relay/config.json`

Set `CHAT_RELAY_HOME` to override the config directory. `config.json` stores non-secret settings plus the credential storage type; authentication tokens are stored separately. Linux and CI environments use a mode-`0600` secret-file fallback unless another store is explicitly selected.

A single account can own multiple computers. Each computer keeps its own agent identity and credential.

## Development

Clone the repository only when developing Chat Relay itself. Normal users should use the zero-checkout `npx` flow above.

Agents must create new WIP backups or Git worktrees only when necessary and only inside the **owning target project's** `.workspace/` folder (e.g. `chat-relay/.workspace/worktrees/<id>`). Do not create sibling project folders. See [Project workspace policy](docs/PROJECT_WORKSPACE_POLICY.md) and `AGENTS.md`; existing legacy folders remain untouched until verified cleanup.

Common development commands:

```bash
npm install
npm start
npm run dev
npm run test:hardening
npm run test:soak
npm run verify:publish
```

The default soak test runs 2,000 deterministic reconnect/telemetry/TUI iterations without a live cloud relay. For a longer local run:

```bash
CHAT_RELAY_SOAK_ITERATIONS=100000 npm run test:soak
```

PowerShell:

```powershell
$env:CHAT_RELAY_SOAK_ITERATIONS=100000; npm run test:soak
```

`npm run verify:publish` checks the publish file set, CLI entrypoint, Worker dry-run build, review artifacts, and production dependency audit.

## Administration

Administration is separate from the public MCP interface. The admin tooling manages users, agents, grants, lifecycle, audit data, and operational cleanup.

Operator commands are available through:

```bash
npm run admin -- <command>
```

Keep `ADMIN_TOKEN` and other deployment secrets out of client configuration and source control.

Optional Cloudflare-pressure circuit breakers can be configured with `USAGE_RECORD_DAILY_BUDGET` (skip optional usage-record DO calls after the per-isolate budget) and `USAGE_DASHBOARD_PUBLISH_DAILY_BUDGET` (cap optional dashboard publish calls from the Usage Durable Object). Both default to disabled and are safeguards, not exact Cloudflare billing meters. The local TUI health monitor also backs off automatically after Cloudflare 1027/429/resource errors.

## Platform notes

- Lite local agent: Windows and macOS, with headless Linux/CI support where the tools are available.
- Official Full GUI and headless: Windows x64; other Full targets are not publicly qualified.
- Desktop control: Windows and macOS (opt-in, separate from the Full monitor).
- Linux desktop control: not implemented.
- MCP transport: Streamable HTTP over HTTPS.
- Local agent transport: outbound WebSocket.
- Node.js: 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+.

## More information

- Public plugin/reviewer flow: `docs/plugin-review.md`
- Google sign-in setup: `docs/google-login.md`
- Source: https://github.com/anusornNeal/chat-relay


## Account-scoped Learn

Chat Relay can persist small, structured pieces of execution context per authenticated account. Learn is **not model training** and it does not capture conversations or ordinary tool payloads automatically.

The MCP surface is:

- `learn_prepare` performs one explicit, relevance-aware preparation pass for the current task. It can combine global, project, and agent memories, then rank and compact them into one advisory context envelope.
- `learn_get` reads raw memories for selected scopes when targeted inspection is needed.
- `learn_put` creates or updates one durable memory when Chat decides a reusable signal is worth keeping.
- `learn_delete` removes one memory.
- `learn_merge_projects` supports direct chat project merging without desktop control. Call `action=preview` with `from` and `to` first; show counts/conflicting keys and obtain explicit user confirmation before `action=commit` with `confirmed=true` and the one-use `confirmationToken`. Previews expire after 10 minutes or when source/target memory metadata changes. Merges use the existing account-scoped transactional backend, preserve IDs and feedback, and permanently alias the source name. The tool never merges based on similar names automatically.
- `learn_feedback` records positive or negative feedback on one memory.

Memories are partitioned by authenticated account using a dedicated Learning Durable Object selected from the server-side `user.id`. Callers cannot provide or override an account id. Supported scopes are `global`, `project`, and `agent`; project and agent memories require a scope key.

Learn remains intentionally lightweight: there are no embeddings, vector database, local LLM, transcript ingestion, or per-tool-call Learn reads/writes. A normal Relay tool call does **not** touch the Learning Durable Object. Storage changes happen only when an explicit Learn mutation is requested. Each account is capped at 512 memories, each memory content field is capped at 4,000 characters, and raw reads return at most 100 records. Do not store credentials, tokens, secrets, raw tool payloads, terminal output, file contents, or screenshots in Learn.

## Explicit one-shot Learn preparation

Chat decides whether learned context is useful for the task. When it is, Chat calls `learn_prepare` once and reuses the returned context for the rest of that task instead of re-preparing before every tool call.

```mermaid
flowchart TD
    U[User starts or continues a task] --> D{Would prior learned context materially help?}
    D -- No --> R[Use ordinary Relay tools]
    D -- Yes --> P[Chat calls learn_prepare once]
    P --> G[Read account-global Learn]
    G --> K[Resolve explicit or project-root project]
    K --> PJ[Read project Learn when available]
    PJ --> A[Resolve explicit or preferred agent]
    A --> AG[Read agent Learn when available]
    AG --> Q[Rank by task query + tool hint + scope]
    Q --> C[Compact to bounded advisory context]
    C --> R2[Chat reuses prepared context for the task]
    R2 --> X[Use ordinary Relay tools without more implicit Learn reads]
```

The decision boundary is deliberate:

- **Chat decides semantic Learn use:** whether to prepare context, whether a correction/preference/workflow is durable enough to learn, and when a targeted raw `learn_get` is needed.
- **Reusable user corrections are active-learning signals by default:** when a user directly corrects a reusable mistake in workflow, tool usage, coding conventions, or response behavior, Chat should call `learn_put` in the same turn without waiting for an explicit "learn". Use global scope for cross-project behavior, project scope for project-specific behavior, and skip one-off situational details.
- **Relay performs mechanical preparation only after `learn_prepare` is explicitly called:** account isolation, project routing from explicit `project-root:<projectKey>` memories or explicit `projectKey`, preferred-agent routing, bounded reads, relevance ranking, and compaction.
- **Ordinary tools stay hot-path clean:** `ping_agent`, file tools, terminal tools, desktop tools, and other MCP calls do not automatically read, rank, inject, or write Learn.
- Learned hints remain advisory and never override authorization, grants, allowed roots, destructive-tool policy, capability checks, safety, or the current user request.

Project aliases are account-scoped mappings stored in the Learning Durable Object. Use **My Learn → Merge projects** to join workspace names (for example `buddy-android` → `buddy2`) once, while retaining memory IDs, feedback, and timestamps; the source becomes a permanent alias for future Learn reads/writes across machines. Aliases are never inferred from similar names, and project resolution occurs only during Learn requests—not on ordinary tool calls. Merges run transactionally; conflicting keys with distinct content are renamed instead of discarded.\n\nRouting hints are explicit memories. A global `project_context` memory with key `project-root:<projectKey>` stores the concrete project root. A `preferred-agent` memory may exist in project scope (preferred) or global scope (fallback). `learn_prepare` can also take explicit `projectKey` and `agentId` values when Chat already knows them.

`learn_prepare` is intentionally one-shot and stateless at the Worker level. There is no warm session cache or durable Learn session state to maintain. This prevents Learn from becoming an implicit per-tool CPU/subrequest tax while still allowing relevance-aware context preparation when it is actually useful.

## Efficient tool usage (agent and MCP must support the new capabilities)

- For multiple independent file edits/creates use **edit_files** (write permission).
  The operation list supports a missing-file create or 1-20 exact replacements per
  file. At most 20 files, 100 replacements and 48 KiB encoded arguments per batch.
  Existing parents are required. Each result identifies its original index and
  success/error; inspect results and retry only failed entries after re-reading.
  UTF-8 is validated; uniform CRLF and BOM are preserved for existing files.
  Updates publish atomically per file and recheck the original bytes before
  replacement; this is not a cross-file transaction or an OS compare-and-swap
  against other programs writing concurrently. Create uses no-clobber publication
  on filesystems supporting hard links.
- **read_multiple_files**, **fs_batch**, and **edit_files** accept an optional
  absolute basePath. With it, paths must be relative and stay beneath that
  canonical directory and allowedRoots, including junction/symlink checks.
  Without it existing path behavior is retained.
- **fs_batch** with deduplicatePreviews=true packs overlapping identical search
  context into sharedPreviews. A match's preview.ref refers to sharedPreviews.id;
  reconstruct the original content by slicing the shared content's lines from
  preview.offset - shared.offset for preview.length lines. Matches, individual
  metadata and search sessions/pagination are preserved. This saves response
  bytes, not repeated search scans.
- **terminal_exec**, **terminal_read** and **terminal_batch_read** default to
  full output. Optional outputMode=summary, tail, or errors limits displayed
  text (outputChars defaults to 2048, range 256-8192). Summary keeps failure
  diagnostics; errors is a heuristic, not a compiler parser. Compact exec
  returns rawOutputId if text was omitted; read it with terminal_read and the
  normal nextSeq cursor. Up to 16 short-command captures for 10 minutes in RAM.
  For compact session reads replay full mode with rawAfterSeq while the session
  buffer is retained. For batches replay full mode with jobIndex. Original
  capture/time/size limits still apply; use terminal_start for verbose/long
  commands. Neither compact output nor a replay executes the command again.
- **get_recent_tool_calls** keeps its legacy array response (up to 100 entries).
  Use view=history with limit and nextCursor to page up to 1000 process-local
  calls; cursor expires on process restart. Use view=stats with days=1..30 for
  UTC-day totals, per-tool calls/failures/durations/bytes, batch item counts,
  observed batch-read share and estimated saved read calls. Saved calls assume
  one separate read per successful read operation; continuation and missed batch
  opportunities are not measured. Terminal-based reads are not classified.
  Only numerical daily aggregates are persisted per agent under the local
  Chat Relay config directory's usage/ folder. No paths, commands, content,
  credentials or screenshots are persisted by this feature. A dirty snapshot
  flushes at most once per 30 seconds and at graceful exit; abrupt termination
  can lose recent counters. Recent detailed entries and compact raw output
  are RAM-only. Each agent's statistics start after it upgrades; no historical
  backfill. Set CHAT_RELAY_USAGE_DISABLED=1 for memory-only aggregates.
- New optional behaviors use distinct agent actions so older agents fail
  explicitly rather than interpreting relative paths or compact requests
  incorrectly. Existing calls remain unchanged. Upgrade the local agent and
  refresh the MCP catalog before using the new features.

No new Cloudflare storage, dependencies or additional routine relay round trips
are needed for these improvements.
