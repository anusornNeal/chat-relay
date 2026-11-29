# Full workspace service (REL-49)

One scoped, durable binding per session; an isolated Git worktree is the default for writable Git tasks. Explicit main/shared selections are persisted as workspace-wide attribution. Research/read-only/desktop sessions do not provision worktrees; document/artifact sessions use a separately authorized owned directory.

The trusted Core provider must authenticate the principal, derive canonical resource claims, enforce them at effect time (including legacy writers), and prove ownership before allowing cleanup. `ensure` commits intent before Git/fs effects, reconciles an existing registration and matching branch after interruptions, and never falls back to main or force-removes foreign files. A failed or ambiguous provision remains explicit. Shared Git refs, caches, ports and devices are not isolated by worktrees.

Cleanup requires an explicit confirmation, terminal session, no unresolved jobs/claims, a clean unlocked owned worktree (including ignored content), and an ancestor check against primary HEAD. It uses no force/global prune; actual cross-process exclusion and the separately authorized maintenance admission provider are REL-60 obligations. Closed task sessions cannot acquire new durable claims; the maintenance provider must use a distinct authorized maintenance owner while protecting and rechecking the closed task. Git and filesystem checks cannot make external writers atomic, and this is not an OS sandbox.

Run `node --test test/full-workspaces/*.test.mjs` with Git available. Tests use disposable local repositories and the actual REL-48 store; admission is a test provider, not production containment. Cross-platform path/junction and live broker integration remain explicit release gates.
