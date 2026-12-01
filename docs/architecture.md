# `gh-gravity` Architecture & Component Reference

`gh-gravity` is an Antigravity plugin composed of a TypeScript stdio MCP server, a `PreToolUse` shell guardrail hook, workflow rules, three progressive skills, and a read-only specialist subagent.

---

## 1. Component Overview

| Component                 | Path                                                                          | Purpose                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plugin manifest**       | [plugin.json](../plugin.json)                                                 | Declares plugin metadata (`gh-gravity` v`0.1.0`) and starter prompts                                                                           |
| **MCP server config**     | [mcp_config.json](../mcp_config.json)                                         | Launches `node ${PLUGIN_ROOT}/server/dist/index.js` with `GHWF_READ_ONLY` and `GHWF_TIMEOUT_MS`                                                |
| **MCP server entrypoint** | [server/src/index.ts](../server/src/index.ts)                                 | Registers all 11 `ghwf_*` tools on `StdioServerTransport`                                                                                      |
| **Headless CLI runner**   | [server/src/gh-runner.ts](../server/src/gh-runner.ts)                         | Executes `gh`/`git` with `shell: false`, timeouts, output caps, and typed `GhRunnerError`                                                      |
| **Repository resolver**   | [server/src/repo-resolver.ts](../server/src/repo-resolver.ts)                 | Validates `owner/repo` slugs, extracts git remote hosts, and resolves active repo metadata                                                     |
| **PreToolUse hook**       | [hooks.json](../hooks.json) + [scripts/gh-guard.mjs](../scripts/gh-guard.mjs) | Intercepts `run_command` (including nested `$()` and backtick subshells) to block destructive/truncated `gh` commands and prompt on raw writes |
| **Workflow rules**        | [rules/AGENTS.md](../rules/AGENTS.md)                                         | Enforces MCP-first usage, untrusted-data handling, and explicit confirmation before public writes                                              |
| **Skills**                | [skills/](../skills/)                                                         | Guided procedures: [pr-review](../skills/pr-review/SKILL.md), [fix-ci](../skills/fix-ci/SKILL.md), [pr-create](../skills/pr-create/SKILL.md)   |
| **Specialist subagent**   | [agents/pr-reviewer.md](../agents/pr-reviewer.md)                             | Context-isolated, read-only PR reviewer with access only to `read_file` and read-only `ghwf_*` tools                                           |

---

## 2. MCP Tools (`ghwf_*`)

### Read-Only Tools

- **`ghwf_repo_context`** ([server/src/tools/repo.ts](../server/src/tools/repo.ts))
  Auto-detects git root, active branch, `origin`/`upstream` remotes, `hostname` (GitHub or Enterprise), structured `accounts` alongside token-filtered `gh auth status` summary, repository metadata (`isFork`, `defaultBranchRef`, `parent`), and any active pull request on the current branch.
- **`ghwf_pr_inspect`** ([server/src/tools/pr.ts](../server/src/tools/pr.ts))
  Supports `mode: "list"` (filterable PR listing) and `mode: "inspect"` (combines `gh pr view` with paginated GraphQL `reviewThreads` queries):
  - Summarizes `statusCheckRollup` into `pullRequest.statusChecks` (`total`, `passed`, `failed`, `pending`, `skippedOrNeutral`, `failingChecks`, `pendingChecks`; pass `includeAllChecks: true` for the full array).
  - Deduplicates `diffHunk` per thread and bounds it by default to the trailing `12` lines / `800` chars (pass `includeFullDiffHunks: true` for untruncated hunks).
  - Bounds `pr.body` (`4,000` chars), `generalComments` (last `20`, `1,500` chars each), and `reviews` (last `20`, skipping empty `COMMENTED` reviews by default).
- **`ghwf_pr_diff`** ([server/src/tools/pr.ts](../server/src/tools/pr.ts))
  Supports `mode: "summary"` (per-file additions/deletions with `filteredByDefault` flags) and `mode: "patch"` (per-file filtering via `filePath`, line pagination via `startLine`/`maxLines`, and default exclusion of 12 noise patterns: `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `go.sum`, `*.min.js`, `*.min.css`, `*.map`, `dist/**`, `build/**`).
- **`ghwf_ci_logs`** ([server/src/tools/ci.ts](../server/src/tools/ci.ts))
  - `mode: "list_workflows"`: lists repository workflows (`id`, `name`, `path`, `state`).
  - `mode: "list_runs"`: lists workflow runs with optional `branch`, `status`, and `limit` filters.
  - `mode: "inspect_run"`: lists all jobs and isolates failed steps.
  - `mode: "fetch_failed_logs"`: downloads raw run log ZIP archives via `gh api .../logs`, extracts logs in memory via `jszip`, ignores `*/system.txt` runner metadata when detecting nested step files so top-level `<index>_<job>.txt` logs are preserved, supports punctuation-tolerant `jobNameFilter`, strips ANSI escape sequences, and supports `focusErrors: true` (context windows around error markers) alongside `tailLines` (default `150`).
- **`ghwf_issue_search`** ([server/src/tools/issues.ts](../server/src/tools/issues.ts))
  Lists/searches (`mode: "list"`) or inspects (`mode: "view"`) both **Issues** (`source: "issues"`) and **GraphQL Discussions** (`source: "discussions"`) with body bounded to `8,000` chars and comments bounded to `2,000` chars.
- **`ghwf_security_alerts`** ([server/src/tools/security.ts](../server/src/tools/security.ts))
  Queries Code Scanning, Dependabot, and Secret Scanning alerts in parallel (`category: "all"` or individual scanner), returning severity counts and compact alert summaries while gracefully reporting `"disabled_or_forbidden"` when a scanner is not enabled.
- **`ghwf_api_readonly`** ([server/src/tools/api.ts](../server/src/tools/api.ts))
  Read-only REST (`GET`) and GraphQL escape hatch. Rejects absolute URLs, `..` path traversal, and GraphQL `mutation`/`subscription` operations (`READ_ONLY_BLOCKED`), capping output at `maxBytes` (default `32,768`, max `131,072`).

### Write-Gated Tools (`GHWF_READ_ONLY`)

All write tools call `assertWriteAllowed` ([server/src/gh-runner.ts](../server/src/gh-runner.ts)) and fail immediately with `READ_ONLY_BLOCKED` when `GHWF_READ_ONLY="true"`:

- **`ghwf_pr_review_action`** ([server/src/tools/pr.ts](../server/src/tools/pr.ts)): `create_inline_comment` (new comment on diff `path`/`line`/`side` via `stdin` JSON), `reply_thread`, `resolve_thread`, `unresolve_thread`, or `submit_review` (`COMMENT`, `APPROVE`, `REQUEST_CHANGES` via `stdin`).
- **`ghwf_pr_write`** ([server/src/tools/pr.ts](../server/src/tools/pr.ts)): `create`, `update`, `close`, `reopen`, `ready`, `convert_to_draft`, or `merge` (`mergeMethod`, `deleteBranch`, `autoMerge`, `subject`, and `body` via `stdin`).
- **`ghwf_issue_write`** ([server/src/tools/issues.ts](../server/src/tools/issues.ts)): `create`, `update`, `comment`, `close`, or `reopen` issues using `stdin` Markdown piping (`--body-file -`).
- **`ghwf_ci_action`** ([server/src/tools/ci.ts](../server/src/tools/ci.ts)): `rerun_failed`, `rerun_job`, `cancel_run`, or `dispatch_workflow` (inputs via `stdin` JSON).

---

## 3. Security & Execution Guarantees

1. **Shell Guard (`PreToolUse` on `run_command`)**: [scripts/gh-guard.mjs](../scripts/gh-guard.mjs) tokenizes shell pipelines/chains (`;`, `&&`, `||`, `|`, `\n`), recursively inspects `$(...)` and backtick subshells outside single quotes, and traverses wrappers (`env`, `command`, `nohup`, `time`, `sudo`):
   - **Denies (`deny`)**: `gh repo delete`, `gh release delete`, `gh secret delete`, `gh variable delete`, `gh ssh-key delete`, `gh gpg-key delete`, `gh issue delete`, `gh auth logout`, `gh auth token`, and `gh run view --log`/`--log-failed`.
   - **Asks confirmation (`ask`)**: 23 raw write/trigger subcommands (`pr create/merge/close/reopen/edit/ready/review/comment`, `issue create/close/reopen/edit/comment`, `release create/edit`, `repo create/edit/fork`, `run rerun/cancel`, `workflow run/enable/disable`), non-`GET` `gh api` calls (including implicit `POST` via `-f`/`-F`/`--field`/`--raw-field`), and interactive `--web` / `auth login` commands.
2. **Headless Process Runner**: `spawn(..., { shell: false })` with `GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`, `PAGER=cat`, `NO_COLOR=1`, `CLICOLOR=0`, `GIT_TERMINAL_PROMPT=0`, configurable `GHWF_TIMEOUT_MS` (`30,000 ms` default), and buffer limits (`10 MiB` text, `50 MiB` binary ZIP).
3. **Structured Error Taxonomy**: `GhRunnerError` maps failures to `GH_NOT_INSTALLED`, `GIT_NOT_INSTALLED`, `AUTH_REQUIRED`, `NOT_FOUND`, `RATE_LIMITED`, `TIMEOUT`, `READ_ONLY_BLOCKED`, `VALIDATION_ERROR`, `OUTPUT_TOO_LARGE`, and `COMMAND_FAILED`, each paired with an actionable `remediation` field.
