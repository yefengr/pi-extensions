# @yefengr/pi-worktree

Create and manage Git linked worktrees from Pi, resume an existing workspace's saved session, or move the current persistent session into a new worktree and continue the original task. Switching and migration use Pi's native session replacement and footer. The extension does not change the process working directory or install a custom status bar. Pi Deck uses a separate managed entry point to create independent sessions without switching the source session.

## Requirements and installation

Targets **Windows 10/11**, macOS, and Linux with **Pi >= 1.5.0**, Node.js >= 22.19.0, and Git available on PATH. Creation, listing, switching, migration, and safe removal use native Node.js APIs and Git argv calls, without a Shell creator or additional runtime dependencies. Bash is needed only for optional project setup hooks on macOS/Linux. Pi supplies the runtime SDK; this package does not bundle another copy.

```bash
pi install npm:@yefengr/pi-worktree
```

Run `/reload` or restart Pi after installation. To remove the extension:

```bash
pi remove npm:@yefengr/pi-worktree
```

Uninstalling the extension does not delete worktrees, branches, or sessions.

## Commands

| Command | Action |
|---|---|
| `/worktree:create` | Collect a name, mode, and Git references, create the worktree, then migrate the persistent session |
| `/worktree:switch` | Resume a saved session in the current repository's main workspace or a Pi-managed worktree |
| `/worktree:migrate` | Migrate the session to an existing Pi-managed linked worktree |
| `/worktree:return` | Resume the exact parent session in its original directory, without arguments or another model turn |
| `/worktree:list` | List Pi-managed worktrees for the repository, newest first |
| `/worktree:remove` | Select one or more worktrees, confirm the scope, and remove them safely |

Switching is available only when the agent is idle. It restores the selected workspace's saved session, including its original ID and conversation, without copying the current conversation or requesting an extra model turn. Selecting the exact current directory is a no-op unless a different session is explicitly selected. Pi's native footer reflects the restored session's actual directory and branch. The extension no longer registers **Ctrl+Alt+W**; use `/worktree:switch` to open the workspace selector.

Commands without arguments use native Pi dialogs in TUI mode. For scripted/RPC use, pass a single JSON object. `repoPath` defaults to the session's current directory; TUI mode asks for it if that directory is outside a Git repository.

```text
/worktree:create {"name":"task-one","mode":"new-branch","baseRef":"main","branch":"feat/task-one"}
/worktree:list
/worktree:switch {"worktreePath":"/absolute/path/to/worktree"}
/worktree:migrate {"worktreePath":"/absolute/path/to/worktree"}
/worktree:remove {"worktreePath":"/absolute/path/to/worktree","confirmed":true}
```

The paths above are placeholders: use the actual path returned by creation or listing. Use `/worktree:return` to follow the native `parentSession` back to the source, including a project subdirectory. Standalone Pi can also return to a manually created worktree still registered in the same repository. This does not make it a managed switch, migration, or removal target. Embedding hosts retain their own authorization checks. If the source file or directory is unavailable, the current session stays open. The two conversations are never merged. Use `/worktree:switch` to choose another session. `/worktree:migrate` accepts managed linked worktrees only.

### Resume workspace sessions

After selecting a workspace, `/worktree:switch` opens its only valid saved session directly. If several sessions exist, TUI mode shows a second selector ordered by recent conversation activity, with the session name or first-message summary, recent activity time, and a short session ID. Cancelling either selector leaves the current session open. A workspace with no recoverable saved session produces a notice; switching does not create or migrate a session as a fallback.

Scripted/RPC calls can select an exact saved session with `sessionId`:

```text
/worktree:switch {"worktreePath":"/absolute/path/to/worktree","sessionId":"full-session-id"}
```

Outside TUI mode, multiple candidates require `sessionId`. The selected session must belong to the target workspace. A missing or invalid file fails recovery rather than opening a blank session. Discovery includes the target's default session directory, the active session storage directory, and the directory of the current session's native parent when present, with canonical-path matching. The parent reference lets a migrated session find its original custom directory even after Pi changes the active storage directory. Arbitrary historical custom directories outside these sources are not searched. An empty or temporary current session can resume an existing saved target session.

### Operation feedback

Creation, switching, migration, and removal show temporary progress through Pi's native status API, without replacing the footer or opening a loading dialog. Status updates include the current stage and actual elapsed seconds; batch removal also shows the target name and `i/n`. Loading and preflight checks finish before selectors or confirmation dialogs open. Status is cleared on completion, failure, cancellation, or session replacement. No percentage or estimated completion time is invented.

TUI displays these statuses in the footer; RPC receives native status updates when UI support is available. Print/JSON modes do not attach terminal UI components. The `worktree_create` and `worktree_remove` tools also send progress through tool updates, including without UI support; final structured results are unchanged. Elapsed updates are transient feedback, not one persistent conversation message per second.

### Creation modes

- `new-branch`: requires `baseRef` and a new `branch`.
- `existing-branch`: requires `branch`; do not supply `baseRef`.
- `detached`: requires `baseRef`; do not supply `branch`.

Names contain lowercase letters, digits, and single hyphens, with a maximum length of 40 characters. On Windows, device names such as `con`, `nul`, `com1`–`com9`, and `lpt1`–`lpt9` are rejected. Worktrees live in `worktrees` beside the agent directory: the default is `~/.pi/worktrees`, **not** `~/.pi/agent/worktrees`. An absolute `PI_CODING_AGENT_DIR` changes the agent directory; its parent determines the worktree root. A leading literal `~` is expanded.

### Project setup hooks

**Windows does not support `.pi/worktree/setup.sh`.** If this path exists in the source repository, creation reports an explicit error before creating the worktree root, branch, or worktree, and before running any hook. Approval does not override this restriction; the hook is never silently skipped and Bash is not located or executed on Windows.

On macOS/Linux, if the source repository contains `.pi/worktree/setup.sh`, creation requires explicit approval. The creator invokes it with `before-create` and `after-create` stages. Approval is bound to the inspected script content; review the file and any symlink target before approving it. TUI creation shows its path, resolved path, and content identifier. Native JSON/tool calls must set `setupHookApproved: true` only after that review. Optionally send `setupHookBlobId` (the source repository's `git hash-object --no-filters .pi/worktree/setup.sh`) to pin an earlier review; a changed or missing script then blocks creation. The TUI pins the ID displayed at confirmation.

Each hook runs in the source directory (`before-create`) or target directory (`after-create`), with the resolved absolute `PI_CODING_AGENT_DIR`, the stage argument, and `PI_WORKTREE_PHASE`, `PI_WORKTREE_SOURCE_ROOT`, `PI_WORKTREE_TARGET`, `PI_WORKTREE_BASE`, `PI_WORKTREE_BRANCH`, `PI_WORKTREE_NAME`, and `PI_WORKTREE_MODE` environment variables. The resolved file and content are checked again before each stage. Hook output is discarded; each stage has a two-minute timeout, and cancellation terminates its POSIX process group.

A failure after creation can leave the worktree for diagnosis; the error identifies its path and stage. Hook output is not echoed into the conversation, to avoid exposing sensitive output. A failed initialization does not migrate the session.

## Model tools and automatic continuation

| Tool | Parameters |
|---|---|
| `worktree_create` | `name`, `mode`, optional `repoPath`, `baseRef`, `branch`, `setupHookApproved`, `setupHookBlobId` |
| `worktree_list` | Optional `repoPath` |
| `worktree_remove` | `worktreePath`, `confirmed`, optional `repoPath`, `keepBranch` |

A successful `worktree_create` in a persistent session schedules a handoff and terminates the current turn. Call it on its own, not alongside other tools in the same batch. Until the handoff completes, further tools in the old directory are blocked. After the first settled event, a real `/worktree:migrate` command switches sessions; only after verifying the replacement directory does an extension-authored message resume the original task once. It does not fabricate human input.

The tool result includes `migrationStatus` (`scheduled` or `unavailable`), a recovery `migrationCommand`, and an optional `migrationReason`, alongside creation details. If the request is cancelled, its source session changes, dispatch fails, or the dispatched command remains unconsumed at the next settled event, the pending gate is cleared instead of replayed. Follow the reported recovery command if needed. Temporary sessions cannot migrate or automatically continue; the created worktree remains usable.

Migration forks the existing persistent session into the target directory, preserving the source as its parent. It is not a second session-state system. The original session file is not rewritten to pretend it ran in another directory.

The package root is the native Pi extension. Ordinary TUI and RPC sessions need no host. Embedders using this native entry can still coordinate migration and removal; a claimed request is never retried outside the host. Pi Deck instead loads the managed tools described below.

### Known migration limitation: a new session has not been saved yet

Pi may allocate a session path before writing the file. If a persistent session contains only setup records, `/worktree:migrate` or migration after creation can fail because there is no saved source to copy. Native Pi may report `Cannot fork: source session file is empty or invalid`. The target worktree remains available.

For migration, send an ordinary message in the source session, wait for the response to finish, and retry `/worktree:migrate` against the existing worktree. Do not recreate the worktree. Workspace session recovery through `/worktree:switch` does not require a saved source file.

## Ownership and safe removal

Only Git-registered worktrees under the Pi worktree root with a valid Pi ownership marker are listed or removed. The marker remains **`pi-worktree-manager.json` in the worktree's Git administrative directory**, with `schemaVersion: 1` and an ISO creation time. This persistent format is intentionally unchanged so existing managed worktrees remain recognized; do not rename the marker.

Removal requires explicit confirmation. It refuses the main workspace, the current session's or process's worktree (including subdirectories), locked worktrees, dirty worktrees, and unregistered or unowned paths. **Removal keeps the local branch by default**, whether it was created with the worktree or already existed. Confirmation alone never authorizes deleting a branch. Only if branch deletion is explicitly requested, select the second scope in the TUI or send `confirmed: true, keepBranch: false` in native JSON/tool calls. The branch must already be merged into the main workspace's `HEAD` and its configured upstream, if any; a failed preflight leaves both the worktree and branch in place. Removal and branch deletion are never forced. Remote branches are never deleted.

A clean detached worktree can be removed only if a local branch (`refs/heads/`) or tag (`refs/tags/`) contains its current commit. A remote-tracking ref, another detached HEAD, or a reflog alone is not enough. If reachability cannot be verified, removal stops without creating a branch.

Batch removal confirms the selected paths and scope, rechecks targets after confirmation, stops on failure, and reports partial success rather than implying all targets were removed. Listing and removal show creation and latest commit times in the process's local timezone; structured timestamps stay ISO strings.

## Node.js and managed hosts

The published package includes ESM JavaScript and declarations for two subpaths. Node.js can load them without a TypeScript loader. The root `index.ts` remains the Pi entry point.

- `@yefengr/pi-worktree/core` exports the Git operations, types and errors without requiring an active session. Supply a `CommandRunner` and the intended agent environment. Use `inspectCreateRequest` to review a hook, then pass both `setupHookApproved: true` and the reviewed `setupHookBlobId` to `createWorktree`. For removal, call `inspectRemoveWorktree` and pass that inspection as the third argument of `removeWorktree` to recheck identity after confirmation. The same branch defaults and detached HEAD checks apply.
- `@yefengr/pi-worktree/managed` exports `registerManagedWorktree(pi)` and the `ManagedWorktreeRequest` type. Load this entry **instead of** the native extension in a managed worker. It registers only `worktree_create`, `worktree_list` and `worktree_remove`, without native commands, migration or a Git fallback. The host supplies the project and session identity; tools do not accept repository or worktree paths.

`worktree_list` takes no arguments. `worktree_create` uses `name`, `mode`, `branch` and `baseRef` as appropriate (use a commit hash for detached mode). Only pass `setupHookBlobId` for a reviewed and explicitly approved script. Omit `task` to start an independent session waiting for input. Otherwise supply a self-contained task with the relevant context, accessible references, constraints and acceptance criteria; the new session does not receive the conversation or uncommitted files. The host inherits the model and thinking level unless explicitly overridden with `provider`, `model` or `thinking`. `worktree_remove` takes `worktreeId` from the list and `confirmed: true`; set `deleteBranch: true` only with separate user authorization. Cleanup does not merge changes.

The host must synchronously claim `pi:worktree:request` on `pi.events` with the payload's `claim(promise)` before the listener returns. It receives `request` and `signal` and owns authorization, cancellation, worktree occupancy, session startup and task delivery. The promise resolves to `{ text, details? }` or rejects with a safe error. Unclaimed, denied or failed requests never run locally or retry automatically; check the original result if a receipt is lost.

## Migration from the local extension

The old `worktree-create`, `worktree-switch`, `worktree-migrate`, `worktree-list`, and `worktree-remove` commands are replaced by the colon-separated commands above; no old aliases are registered. Model tools remain available, and workspace selection uses `/worktree:switch` without a registered shortcut. New extension messages use `worktree:message`; Pi can still read old session messages without a conversion step. Disable the old local extension when enabling this package to avoid duplicate tools.

## Development

```bash
npm run typecheck -w @yefengr/pi-worktree
npm run lint -w @yefengr/pi-worktree
npm test -w @yefengr/pi-worktree
npm pack --dry-run -w @yefengr/pi-worktree
```

Tests include the migrated domain/session regressions, native Node.js coverage of the former creator Shell cases, isolated tool/command/RPC smokes, a real Pi CLI round trip using a relative built-in `read` against a loopback-only synthetic model, and unpacked-tarball creation/removal. Windows hook tests assert early rejection rather than requiring Bash. Packaging tests require `tar` on PATH and invoke npm through Node.js plus `npm-cli.js`, not `npm.cmd`. Windows drive/UNC and junction behavior must be verified on real Windows; a passing Linux run alone is not Windows runtime evidence. Fixtures are temporary and cleaned up; tests do not use real model credentials or user worktrees.

## License

[MIT](./LICENSE).
