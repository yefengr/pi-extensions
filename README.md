# pi-extensions

[Pi](https://pi.dev) extensions maintained by [yefengr](https://github.com/yefengr). Each package is an independent npm package and can be installed on its own.

## Packages

| Package | Description | Status |
|---|---|---|
| [`@yefengr/pi-notify`](./packages/pi-notify) | Desktop notifications through native terminal OSC protocols, with no system notification helper | Published |
| [`@yefengr/pi-monitor`](./packages/pi-monitor) | Background command monitoring with one-shot or continuous checks, notification-only or explained delivery | Published |
| [`@yefengr/pi-task-efficiency`](./packages/pi-task-efficiency) | Task efficiency review with scope confirmation, deterministic metrics, and actionable suggestions | Published |
| [`@yefengr/pi-task-status`](./packages/pi-task-status) | Model-maintained task status, progress, and automatic session names | Not yet published |
| [`@yefengr/pi-subagents`](./packages/pi-subagents) | In-process subagent runtime with background execution, steering, resume, and lifecycle events | Published |
| [`@yefengr/pi-provider-manager`](./packages/pi-provider-manager) | API providers, Codex accounts and per-session routing | [npm](https://www.npmjs.com/package/@yefengr/pi-provider-manager) |
| [`@yefengr/pi-worktree`](./packages/pi-worktree) | Managed Git worktrees, saved workspace sessions, persistent session migration, and one-time task continuation | [npm](https://www.npmjs.com/package/@yefengr/pi-worktree) |

## Install

Requires Pi 1.x and Node.js >= 22.19.0.

```bash
pi install npm:@yefengr/pi-monitor
pi install npm:@yefengr/pi-notify
```

Run `/reload` or restart Pi after installation. Remove a package with:

```bash
pi remove npm:@yefengr/pi-monitor
```

## Naming

Naming is layered: the capability root stays fixed, while each layer uses the word shape that matches its role.

1. Capability root: one stable word or phrase per extension, such as `notify`, `monitor`, `task-efficiency`, `subagents`, or `worktree`. Never abbreviate it or replace it with a synonym (`efficiency` for `task-efficiency`, `agent` for `subagents`).
2. Package: `@yefengr/pi-<capability>`. Plural is allowed when the capability is a set.
3. Command: `<capability>`. Multiple commands use `<capability>:<action>`.
4. Tool: `<capability>`, `<capability>_<action>`, or `<capability>_<object>`. Use the singular capability form when one call operates on a single element.
5. Event, record, and log namespace: `<capability>:*`; log paths use the capability as the directory name. Cross-package service keys use `@yefengr/pi-<capability>:service`, because `Symbol.for` requires global uniqueness.
6. Skill: `<action>-<capability>`. The `pi-` package prefix never appears in a skill name.

New interfaces follow these rules. The migrated `task-status` package retains its existing tool and record names for compatibility with existing sessions.

| Capability | Package | Command | Tool | Event / record | Skill |
|---|---|---|---|---|---|
| notify | `pi-notify` | `notify:*` | `notify_user` | `notify:*` | — |
| monitor | `pi-monitor` | `monitor` | `monitor` | `.pi/logs/monitor` | `wait-monitor` |
| task-efficiency | `pi-task-efficiency` | `task-efficiency` | `task_efficiency_*` | `task-efficiency:*` | `analyze-task-efficiency` |
| task-status | `pi-task-status` | — | `update_task_status` | `task-status-state`, `task-status-session-name` | — |
| subagents | `pi-subagents` | `subagents:*` | `subagent` | `subagents:*` | `orchestrate-subagents` |
| worktree | `pi-worktree` | `worktree:*` | `worktree_*` | `worktree:message` | — |

## Development

The native Windows 10/11 implementation and remaining client validation for Monitor and Worktree are documented in the [Windows compatibility adjustment plan](./docs/plans/windows-support.md) (Chinese). Monitor uses best-effort Windows process cleanup; Worktree's core needs no Bash, and Windows projects with `setup.sh` are rejected before creation.

The implemented subagents upstream sync — in-process sessions, selective adoption of the gotgenes and tintinweb improvements, and same-parent-only cold recovery — is documented in the [Subagents upstream sync plan](./docs/plans/subagents-upstream-sync.md) (Chinese).

```bash
npm install
npm run verify       # typecheck + lint + tests + doc links + packed contents
npm run typecheck
npm run lint
npm test
npm run test:contracts # real producer-to-consumer compatibility checks
npm run check:docs
```

Use the Node version from `.node-version` for development (for example `nvm use` or `fnm use`). Node 22.19 remains the minimum supported version. `npm run verify` is the same entry point Ubuntu CI uses; CI runs it on both the `.node-version` runtime and Node 22.19, the minimum version declared in `engines`. Separate Windows Server jobs validate Monitor, Worktree, Subagents and Task Status on both runtimes (Monitor and Worktree include real tarball smoke tests) and feed the same required `verify` gate. They do not replace Windows 10/11 client acceptance or claim Windows support for every package. Verify a single package:

```bash
npm test -w @yefengr/pi-monitor
npm run typecheck -w @yefengr/pi-notify
```

Inspect the published tarball before releasing:

```bash
npm pack --dry-run -w @yefengr/pi-monitor
```

### Shared engineering conventions

All packages inherit TypeScript options from `tsconfig.base.json` and lint rules from the root `biome.json`. Package configurations keep only local file scopes, aliases, and required interoperability options. Every workspace exposes `typecheck` and `lint`; lint does not format source files. `pi-subagents` additionally retains import organization checks.

Each package keeps a stable root `index.ts` for Pi loading, implementation in `src/`, and tests and test helpers in `tests/`. Package-specific directories such as `scripts/`, `skills/`, and `docs/` remain at the package root. Published tarballs include the runtime implementation but not tests.

Within `src/`, keep Pi registration, lifecycle wiring, and UI at the extension boundary; separate business logic from those adapters where the package's complexity warrants it. Lightweight notification handlers, the monitor engine, the review pipeline's `core/` and `extension/` layers, and the subagent runtime retain their own internal organization and test runners.

Cross-package record changes must update their consumers and the tests in `scripts/contracts/`. These tests call the actual producer and consume its serialized output; they run through `npm test` and CI's existing `npm run verify`. Historical lifecycle v2 and current v3 records are both readable by task-efficiency, without adding a runtime dependency on subagents. Repository-only TypeScript configurations are not shipped in extension tarballs.

## Publishing

**Merging a version bump to `main` publishes directly to npm, without a manual approval step.** Only `pi-monitor`, `pi-subagents`, `pi-provider-manager`, and `pi-worktree` are [allowlisted](./scripts/release.mjs). Other workspaces remain in CI but cannot be released through these workflows. Existing packages and releases are unaffected.

### One-time npm setup

Configure a Trusted Publisher on npmjs.com for **each** package being published (including new packages before their first release):

- Provider: GitHub Actions
- Owner: `yefengr`
- Repository: `pi-extensions`
- Workflow filename: `release.yml`
- Environment: leave empty (this workflow does not use a GitHub environment)

Allow direct `npm publish`. npm validates the calling workflow `release.yml`, which delegates each package to [publish-package.yml](./.github/workflows/publish-package.yml). No npm token is needed.

### Release a version

For example:

```bash
npm version patch --workspace @yefengr/pi-monitor --no-git-tag-version
```

Include the workspace `package.json` and root `package-lock.json` in the PR. CI runs on PRs and manual requests, not on every push to `main`. On merge, [Release](./.github/workflows/release.yml) compares package versions with the previous commit and skips unchanged or already-public versions. Registry errors stop planning. If any candidates remain, Release runs the full reusable CI once on the merged commit.

Each package then has its own independent jobs:

1. **Pack** runs `prepublishOnly` and `npm pack` (including `prepack`) and validates the tarball identity.
2. **Publish** validates the downloaded tarball and runs `npm publish` with OIDC and provenance, without installing dependencies or running package scripts.
3. **Finalize** checks npm's exact package name, version and SHA-512 against the uploaded tarball, creates the annotated `<package-directory>-v<version>` tag at the published commit, and creates the GitHub Release immediately. Only this job can write repository contents.

### Recover a failed release

- **Not yet public:** run **Release** manually on `main` for one package. This publishes its current version if missing, even without a new bump. For authentication failures, check the Trusted Publisher settings above.
- **Published, but finalization failed:** rerun only the failed `finalize` job on the original run. Do not upload again. Investigate any integrity mismatch before proceeding.
- **Public version and existing tag:** run [GitHub Release](./.github/workflows/github-release.yml) manually on `main` with the package directory and optional historical version. This only creates a missing release; it does not create tags or publish to npm.

Publishing does not update installed Pi copies or deploy a server.

## License

MIT, except [`packages/pi-subagents`](./packages/pi-subagents), which retains the upstream `tintinweb` MIT copyright notice. See [LICENSE](./LICENSE).
