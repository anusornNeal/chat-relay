import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 256 * 1024;
const DEFAULT_PROTECTED_BRANCHES = new Set(["main", "master", "develop"]);
const workspaceError = code => Object.assign(new Error(code), {code});

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function comparablePath(value, platform = process.platform) {
  const resolved = path.resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseWorktrees(output) {
  const entries = [];
  let current = null;

  const value=String(output||"");
  for (const line of value.includes("\0")?value.split("\0"):value.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length), branch: null, detached: false, head:null,locked:false,bare:false };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("branch refs/heads/")) current.branch = line.slice("branch refs/heads/".length);
    if (line === "detached") current.detached = true;
    if(line.startsWith("HEAD "))current.head=line.slice(5);
    if(line==="locked"||line.startsWith("locked "))current.locked=true;
    if(line==="bare")current.bare=true;
  }

  if (current) entries.push(current);
  return entries;
}

async function runGit(cwd, args, options = {}) {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...(options.safe?["-c","core.fsmonitor=false","-c","core.hooksPath="+(process.platform==="win32"?"NUL":"/dev/null")]:[]), ...args], {
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      ...(options.safe?{env:{...Object.fromEntries(Object.entries(process.env).filter(([key])=>["path","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all"].includes(key.toLowerCase()))),GIT_TERMINAL_PROMPT:"0"},timeout:30000}:{}),
    });
    return {
      ok: true,
      stdout: String(result.stdout || ""),
      stderr: String(result.stderr || ""),
      exitCode: 0,
    };
  } catch (error) {
    const exitCode = Number.isInteger(error?.code) ? error.code : null;
    if (Array.isArray(options.allowExitCodes) && options.allowExitCodes.includes(exitCode)) {
      return {
        ok: false,
        stdout: String(error?.stdout || ""),
        stderr: String(error?.stderr || ""),
        exitCode,
      };
    }
    const detail = String(error?.stderr || error?.message || "git_command_failed").trim();
    const wrapped = new Error(options.errorCode || "git_command_failed");
    wrapped.cause = detail;
    throw wrapped;
  }
}

export class GitWorktreeManager {
  constructor(roots = [], options = {}) {
    this.roots = Array.isArray(roots) ? roots.map((root) => path.resolve(String(root))) : [];
    this.platform = String(options.platform || process.platform);
  }

  async #resolveAllowedExisting(input) {
    if (typeof input !== "string" || input.length === 0 || input.length > 2048) {
      throw new Error("invalid_path");
    }
    const target = await fs.realpath(path.resolve(input));
    for (const root of this.roots) {
      const canonicalRoot = await fs.realpath(root).catch(() => path.resolve(root));
      if (within(canonicalRoot, target)) return target;
    }
    throw new Error("path_not_allowed");
  }

  async #primary(repoPathInput) {
    const repo=await this.#resolveAllowedExisting(repoPathInput);
    const listed=await runGit(repo,["worktree","list","--porcelain","-z"],{safe:true});
    const entries=parseWorktrees(listed.stdout),first=entries[0];
    if(!first||first.bare||!first.path)throw new Error("full_primary_worktree_not_found");
    const root=await this.#resolveAllowedExisting(first.path);
    return {root,entries,first};
  }

  #ownedTarget(root,workspaceId){
    if(typeof workspaceId!=="string"||!/^ws-[a-f0-9]{32}$/.test(workspaceId))throw new Error("full_invalid_workspace_id");
    return {rootRef:path.join(root,".workspace","worktrees","full-"+workspaceId),branch:"relay-full/"+workspaceId};
  }

  async #parents(root,{create=false}={}){
    let current=root;
    for(const name of [".workspace","worktrees"]){
      current=path.join(current,name);
      let stat;
      try{stat=await fs.lstat(current);}
      catch(error){
        if(error.code!=="ENOENT")throw error;
        if(!create)continue;
        try{await fs.mkdir(current);}catch(cause){if(cause.code!=="EEXIST")throw cause;}
        stat=await fs.lstat(current);
      }
      if(stat&&(!stat.isDirectory()||stat.isSymbolicLink()||comparablePath(await fs.realpath(current),this.platform)!==comparablePath(current,this.platform)))
        throw new Error("full_workspace_path_alias");
    }
  }

  async #exists(target){
    try{return await fs.lstat(target);}catch(error){if(error.code==="ENOENT")return null;throw error;}
  }

  async #branch(root,branch){
    const result=await runGit(root,["rev-parse","--verify","--quiet","refs/heads/"+branch],{safe:true,allowExitCodes:[1]});
    return result.ok?result.stdout.trim():null;
  }

  async #status(root){
    const status=await runGit(root,["status","--porcelain=v1","-z","--untracked-files=all"],{safe:true});
    return "sha256:"+createHash("sha256").update(status.stdout).digest("hex");
  }

  async planOwned(repoPath,{workspaceId,baseRef="HEAD"}={}){
    const {root}=await this.#primary(repoPath);
    const target=this.#ownedTarget(root,workspaceId);
    if(typeof baseRef!=="string"||!baseRef||baseRef.length>256||/[\0\r\n]/.test(baseRef))throw new Error("full_invalid_workspace_base");
    const ref=await runGit(root,["rev-parse","--verify","--end-of-options",baseRef+"^{commit}"],{safe:true});
    const baseCommit=ref.stdout.trim();
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit))throw new Error("full_invalid_workspace_base");
    // Never edit the caller's ignore file to make isolation possible.
    const ignored=await runGit(root,["check-ignore","-q","--",path.relative(root,target.rootRef)],{safe:true,allowExitCodes:[1]});
    if(!ignored.ok)throw new Error("full_workspace_directory_not_ignored");
    await this.#parents(root);
    return {...target,primaryRootRef:root,baseCommit};
  }

  #assertSharedTarget(root,selected,{expectedBranch,expectedHead}={}){
    if(!selected||selected.bare||selected.detached||!selected.branch)
      throw workspaceError("full_shared_worktree_not_registered");
    const managed=path.join(root,".workspace","worktrees");
    const relative=path.relative(managed,selected.path);
    // The deterministic namespace belongs exclusively to Full's isolated
    // provider, even if an external Git operation renamed its branch.
    const ownedPath=within(managed,selected.path)&&/^full-ws-[a-f0-9]{32}$/i.test(relative.split(path.sep)[0]);
    if(ownedPath||/^relay-full\//i.test(selected.branch))
      throw workspaceError("full_workspace_requires_owner");
    if(expectedBranch!==undefined&&selected.branch!==expectedBranch)
      throw workspaceError("full_workspace_branch_mismatch");
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(selected.head||"")||
       expectedHead!==undefined&&selected.head!==expectedHead)
      throw workspaceError("full_workspace_head_mismatch");
  }

  async planShared(repoPath,{mode,sharedPath,expectedBranch,expectedHead}={}){
    if(!["main","shared"].includes(mode))throw workspaceError("full_explicit_workspace_required");
    const {root,entries,first}=await this.#primary(repoPath);
    if(mode==="main"&&comparablePath(repoPath,this.platform)!==comparablePath(root,this.platform))
      throw workspaceError("full_workspace_main_path_mismatch");
    const target=mode==="main"?repoPath:sharedPath;
    const requested=await this.#resolveAllowedExisting(target);
    if(comparablePath(target,this.platform)!==comparablePath(requested,this.platform))
      throw workspaceError("full_workspace_path_alias");
    const selected=mode==="main"?first:entries.find(x=>comparablePath(x.path,this.platform)===comparablePath(requested,this.platform));
    this.#assertSharedTarget(root,selected,{expectedBranch,expectedHead});
    const rootRef=await this.#resolveAllowedExisting(selected.path);
    if(comparablePath(rootRef,this.platform)!==comparablePath(requested,this.platform))
      throw workspaceError("full_workspace_path_alias");
    return {rootRef,primaryRootRef:root,branch:selected.branch,baseCommit:selected.head,baselineStatusFingerprint:await this.#status(rootRef)};
  }

  async #ownedPlan(binding){
    if(binding?.workspaceKind!=="git"||binding.mode!=="isolated")throw new Error("full_invalid_workspace_binding");
    const {root,entries}=await this.#primary(binding.primaryRootRef);
    const planned=this.#ownedTarget(root,binding.workspaceId);
    if(comparablePath(planned.rootRef,this.platform)!==comparablePath(binding.rootRef,this.platform)||
       planned.branch!==binding.branch||! /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(binding.baseCommit||""))
      throw new Error("full_workspace_intent_mismatch");
    await this.#parents(root);
    const target=entries.find(x=>comparablePath(x.path,this.platform)===comparablePath(planned.rootRef,this.platform));
    const other=entries.find(x=>x.branch===planned.branch&&x!==target);
    if(other)throw new Error("full_workspace_branch_in_use");
    const stat=await this.#exists(planned.rootRef);
    if(stat&&(!stat.isDirectory()||stat.isSymbolicLink()||comparablePath(await fs.realpath(planned.rootRef),this.platform)!==comparablePath(planned.rootRef,this.platform)))
      throw new Error("full_workspace_path_alias");
    // Both Git observations are independent and read-only. Wait for both
    // even on failure; no subprocess may outlive this admission boundary.
    const results=await Promise.allSettled([
      runGit(root,["check-ignore","-q","--",path.relative(root,planned.rootRef)],{safe:true,allowExitCodes:[1]}),
      this.#branch(root,planned.branch)
    ]);
    const failure=results.find(result=>result.status==="rejected");
    if(failure)throw failure.reason;
    if(!results[0].value.ok)throw new Error("full_workspace_directory_not_ignored");
    return {root,planned,target,stat,branchHead:results[1].value};
  }

  async assertOwnedFresh(binding){
    const view=await this.#ownedPlan(binding);
    if(view.target||view.stat||view.branchHead)throw new Error("full_workspace_already_exists");
    return true;
  }

  // Core broker holds the Git metadata + target claims. A durable pending
  // binding (with immutable root, branch and base) must have been committed.
  async provisionOwned(binding){
    if(!["pending","failed","ready"].includes(binding?.state))throw new Error("full_workspace_intent_required");
    const view=await this.#ownedPlan(binding),{root,planned,target,stat,branchHead}=view;
    if(target){
      if(!stat||target.detached||target.branch!==planned.branch||!branchHead||target.head!==branchHead)
        throw new Error("full_workspace_reconciliation_required");
      await this.#resolveAllowedExisting(planned.rootRef);
      return {state:"ready",rootRef:planned.rootRef,branch:planned.branch,resumed:true};
    }
    if(binding.state==="ready")throw new Error("full_workspace_missing");
    if(stat)throw new Error("full_workspace_unregistered_path");
    if(branchHead&&branchHead!==binding.baseCommit)throw new Error("full_workspace_branch_changed");
    await this.#parents(root,{create:true});
    // No reset/force/cleanup on failure. If a branch was created before an
    // interrupted checkout, a matching intent can resume that exact branch.
    const args=branchHead?["worktree","add",planned.rootRef,planned.branch]:
      ["worktree","add","-b",planned.branch,planned.rootRef,binding.baseCommit];
    await runGit(root,args,{safe:true,errorCode:"full_workspace_provision_failed"});
    const after=await this.#ownedPlan(binding);
    if(!after.target||!after.stat||after.target.branch!==planned.branch||after.target.head!==after.branchHead)
      throw new Error("full_workspace_reconciliation_required");
    return {state:"ready",rootRef:planned.rootRef,branch:planned.branch,resumed:false};
  }

  async inspectOwned(binding){
    if(binding?.state!=="ready")throw new Error("full_workspace_not_ready");
    return this.provisionOwned(binding);
  }

  async inspectShared(binding,{expectedBranch,expectedHead}={}){
    const {root,entries}=await this.#primary(binding.primaryRootRef);
    if(comparablePath(root,this.platform)!==comparablePath(binding.primaryRootRef,this.platform))throw workspaceError("full_shared_workspace_changed");
    const selected=entries.find(x=>comparablePath(x.path,this.platform)===comparablePath(binding.rootRef,this.platform));
    if(!selected||selected.detached||selected.branch!==binding.branch)
      throw workspaceError("full_shared_workspace_changed");
    // Pending bindings must still match the observed HEAD at admission.
    // Ready bindings may advance normally via commits in the same checkout.
    this.#assertSharedTarget(root,selected,{expectedBranch,expectedHead:expectedHead??(binding.state==="ready"?undefined:binding.baseCommit)});
    const canonical=await this.#resolveAllowedExisting(selected.path);
    if(comparablePath(canonical,this.platform)!==comparablePath(binding.rootRef,this.platform))
      throw workspaceError("full_workspace_path_alias");
    return {state:"ready",rootRef:binding.rootRef,branch:selected.branch,attribution:"workspace-wide",baselineStatusFingerprint:binding.baselineStatusFingerprint};
  }

  async cleanupOwned(binding,{confirmed=false,checkInactive}={}){
    if(!confirmed||typeof checkInactive!=="function"||await checkInactive()!==true)throw new Error("full_workspace_cleanup_blocked");
    const {root,planned,target,stat}=await this.#ownedPlan(binding);
    if(!target||!stat||target.detached||target.branch!==planned.branch||target.locked)throw new Error("full_workspace_cleanup_blocked");
    const dirty=await runGit(planned.rootRef,["status","--porcelain=v1","-z","--untracked-files=all","--ignored=matching"],{safe:true});
    if(dirty.stdout.length)throw new Error("full_workspace_dirty_or_ignored");
    const merged=await runGit(root,["merge-base","--is-ancestor","refs/heads/"+planned.branch,"HEAD"],{safe:true,allowExitCodes:[1]});
    if(!merged.ok)throw new Error("full_workspace_unmerged");
    // Revalidate active work immediately before the destructive operation.
    if(await checkInactive()!==true)throw new Error("full_workspace_cleanup_blocked");
    await runGit(root,["worktree","remove",planned.rootRef],{safe:true,errorCode:"full_workspace_remove_failed"});
    // Only the exact owned branch, no force or global prune.
    try{await runGit(root,["branch","-d","--",planned.branch],{safe:true,errorCode:"full_workspace_branch_delete_failed"});}
    catch{return {ok:false,worktreeRemoved:true,branchDeleted:false,branch:planned.branch,error:"full_workspace_branch_delete_failed"};}
    return {ok:true,worktreeRemoved:true,branchDeleted:true,branch:planned.branch};
  }

  async cleanup(repoPathInput, worktreePathInput) {
    let repoPath;
    let worktreePath;
    try {
      repoPath = await this.#resolveAllowedExisting(repoPathInput);
      worktreePath = await this.#resolveAllowedExisting(worktreePathInput);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "path_validation_failed" };
    }

    if (comparablePath(repoPath, this.platform) === comparablePath(worktreePath, this.platform)) {
      return { ok: false, error: "repo_path_is_target_worktree" };
    }

    let repoRoot;
    try {
      const rootResult = await runGit(repoPath, ["rev-parse", "--show-toplevel"], { errorCode: "not_a_git_repository" });
      repoRoot = await this.#resolveAllowedExisting(rootResult.stdout.trim());
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "not_a_git_repository" };
    }

    let worktrees;
    try {
      const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"], { errorCode: "worktree_list_failed" });
      worktrees = parseWorktrees(listed.stdout);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "worktree_list_failed" };
    }

    const primary = worktrees[0];
    if (!primary) return { ok: false, error: "primary_worktree_not_found" };
    const repoKey = comparablePath(repoRoot, this.platform);
    if (comparablePath(primary.path, this.platform) !== repoKey) {
      return { ok: false, error: "repo_path_not_primary_worktree" };
    }

    const targetKey = comparablePath(worktreePath, this.platform);
    const target = worktrees.find((entry) => comparablePath(entry.path, this.platform) === targetKey);
    if (!target) return { ok: false, error: "worktree_not_registered" };

    if (repoKey === targetKey) {
      return { ok: false, error: "primary_worktree_protected" };
    }
    if (target.detached || !target.branch) return { ok: false, error: "detached_worktree_not_supported" };
    if(target.branch.startsWith("relay-full/"))return {ok:false,error:"full_workspace_requires_broker"};
    if (DEFAULT_PROTECTED_BRANCHES.has(target.branch.toLowerCase())) {
      return { ok: false, error: "protected_branch", branch: target.branch };
    }

    let dirty;
    try {
      const status = await runGit(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"], { errorCode: "worktree_status_failed" });
      dirty = status.stdout.trim();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "worktree_status_failed" };
    }
    if (dirty) {
      return {
        ok: false,
        error: "dirty_worktree",
        branch: target.branch,
        changedEntries: dirty.split(/\r?\n/).filter(Boolean).length,
      };
    }

    let repoHead = "HEAD";
    try {
      const head = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"], { errorCode: "repo_head_failed" });
      repoHead = head.stdout.trim() || "HEAD";
      const merged = await runGit(
        repoPath,
        ["merge-base", "--is-ancestor", `refs/heads/${target.branch}`, "HEAD"],
        { allowExitCodes: [1], errorCode: "merge_check_failed" },
      );
      if (!merged.ok) {
        return { ok: false, error: "branch_not_merged", branch: target.branch, mergedInto: repoHead };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "merge_check_failed" };
    }

    try {
      await runGit(repoPath, ["worktree", "remove", worktreePath], { errorCode: "worktree_remove_failed" });
      await runGit(repoPath, ["worktree", "prune"], { errorCode: "worktree_prune_failed" });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "worktree_remove_failed",
        branch: target.branch,
      };
    }

    try {
      await runGit(repoPath, ["branch", "-d", "--", target.branch], { errorCode: "branch_delete_failed" });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "branch_delete_failed",
        branch: target.branch,
        worktreeRemoved: true,
        branchDeleted: false,
      };
    }

    return {
      ok: true,
      repoPath: repoRoot,
      worktreePath,
      branch: target.branch,
      mergedInto: repoHead,
      worktreeRemoved: true,
      pruned: true,
      branchDeleted: true,
    };
  }
}

export { parseWorktrees };
