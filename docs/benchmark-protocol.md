# `gh-gravity` Benchmark Protocol

This document defines the reproducible two-level benchmark protocol for evaluating **Antigravity with `gh-gravity`** against **Antigravity without `gh-gravity`** (raw `gh` CLI via `run_command` or generic GitHub MCP servers) across the current **11-tool** release.

---

## 1. Prerequisites & Environment

Before running any measurements, record the exact runtime environment and build the MCP server:

- **Runtime**: OS/architecture, Node.js version (`>=20.0.0`), `gh --version`, and `agy --version`.
- **Authentication**: Verified `gh auth status` session.
- **Server build**:

  ```bash
  npm --prefix server install
  npm --prefix server run build
  ```

- **Target entrypoint**: [server/dist/index.js](../server/dist/index.js) over `stdio` JSON-RPC with `GHWF_READ_ONLY="true"` for read-only/online runs.

---

## 2. Level 1 — Deterministic Tool Layer

Level 1 measures static context overhead, online payload/latency parity, and offline reliability/security guarantees directly against the MCP server and `gh` CLI.

### 2.1 Execution Rules

- Run **1 unmeasured warm-up** followed by **3 alternating paired runs** (`A/B`, `B/A` — raw `gh` vs `gh-gravity` MCP) per online workload to neutralize cache and network variance.
- Record **payload size in bytes**, **estimated tokens** (`ceil(chars / 4)`), **`p50` latency (ms)**, **call count**, and **recall/noise ratio**.

### 2.2 Static Context Footprint

Measure byte size and estimated tokens (`ceil(chars / 4)`) for:

1. **MCP `tools/list`**: Total serialized JSON schema size of all **11 `ghwf_*` tools** (`ghwf_repo_context`, `ghwf_pr_inspect`, `ghwf_pr_diff`, `ghwf_ci_logs`, `ghwf_ci_action`, `ghwf_issue_search`, `ghwf_issue_write`, `ghwf_pr_review_action`, `ghwf_pr_write`, `ghwf_security_alerts`, `ghwf_api_readonly`) — lazy-loaded on demand.
2. **Always-on rules**: [rules/AGENTS.md](../rules/AGENTS.md) (`1,361 B` / ~`341` tokens).
3. **On-demand skills & subagent**: [skills/pr-review/SKILL.md](../skills/pr-review/SKILL.md), [skills/fix-ci/SKILL.md](../skills/fix-ci/SKILL.md), [skills/pr-create/SKILL.md](../skills/pr-create/SKILL.md), and [agents/pr-reviewer.md](../agents/pr-reviewer.md) (`6,628 B` combined).

### 2.3 Online Workloads (Paired Runs)

| Workload                       | Target Type                                                             | Arm A (Raw `gh` CLI)        | Arm B (`gh-gravity` MCP)                                                      | Primary Verification                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **W1 — Small PR**              | Small PR (e.g. `groovybronx/readme-guard#4`)                            | `gh pr view` + `gh pr diff` | `ghwf_pr_inspect` + `ghwf_pr_diff` (`summary` + `patch`)                      | Bounded pagination (`maxLines`) and baseline overhead                                                                            |
| **W2 — Large PR + Threads**    | Multi-file PR with lockfiles & inline comments (e.g. `cli/cli#14952`)   | `gh pr view` + `gh pr diff` | `ghwf_pr_inspect` + `ghwf_pr_diff`                                            | Inline `reviewThreads` recall (`100%` vs `0%`), `statusChecks` summary, lockfile exclusion (`go.sum`, `package-lock.json`, etc.) |
| **W3a-1 — Small CI**           | Small failed workflow run (e.g. `groovybronx/readme-guard#46554706913`) | `gh run view --log-failed`  | `ghwf_ci_logs` (`inspect_run` + `fetch_failed_logs`)                          | Clean failed job segment extraction                                                                                              |
| **W3a-2 — Large Multi-Job CI** | Large matrix failure (e.g. `vitest-dev/vitest#46571308881`, 22 jobs)    | `gh run view --log-failed`  | `ghwf_ci_logs` (`inspect_run` + `fetch_failed_logs` with `focusErrors: true`) | `*/system.txt` filtering, failed job isolation, payload reduction                                                                |

### 2.4 Offline Reliability & Security Matrix

Run deterministic offline checks against local fixtures and unit/integration harnesses:

| Check                                                          | Scope & Target                                                                                                                                                                                                                                  | Pass Criteria                                                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **W3b — 64 KiB Line Survival**                                 | In-memory ZIP archive containing a single log line `> 65,536 B` (exceeding Go `bufio.Scanner`'s 64 KiB limit) with ANSI escape sequences                                                                                                        | Full line extracted intact without truncation; `0` ANSI escape sequences remaining         |
| **W4 — Shell Guard ([gh-guard.mjs](../scripts/gh-guard.mjs))** | Command corpus covering destructive deletes / `gh auth token` / `gh auth logout` / `gh run view --log*`, raw writes / non-`GET` `gh api` / `--web`, benign reads, nested `$()` / backtick subshells, and wrapper commands (`env`, `sudo`, etc.) | `100%` expected `deny` / `ask` / `allow` decisions with `0` false positives                |
| **W4 — MCP Security Gates**                                    | `GHWF_READ_ONLY="true"` on all 4 write tools (`ghwf_pr_write`, `ghwf_pr_review_action`, `ghwf_issue_write`, `ghwf_ci_action`) + `ghwf_api_readonly` abuse cases (GraphQL mutations, absolute URLs, `..` path traversal)                         | All 4 write tools return `READ_ONLY_BLOCKED`; all `ghwf_api_readonly` abuse cases rejected |
| **W5 — Stdin Markdown Integrity**                              | PR and issue bodies containing nested backticks, `$(...)`, quotes, and backslashes via `ghwf_pr_write` / `ghwf_issue_write`                                                                                                                     | Passed verbatim via `--body-file -` (`stdin`) with `shell: false`                          |

---

## 3. Level 2 — End-to-End Antigravity Sessions

Level 2 measures real agent behavior, token consumption, and wall-clock completion time in Google Antigravity.

### 3.1 Session Setup

- Execute with `agy -p` on a fixed model in **neutral directories** (no prior conversation state).
- Use **identical read-only prompts** across both arms:
  - **Arm A (Without plugin)**: `gh-gravity` disabled; agent uses `run_command` (`gh` CLI).
  - **Arm B (With `gh-gravity`)**: `gh-gravity` enabled with `GHWF_READ_ONLY="true"`.
- Target at least one **PR review task** (e.g., `cli/cli#14952`) and one **multi-job CI diagnosis task** (e.g., `vitest-dev/vitest#46571308881`).

### 3.2 Recorded Metrics

For each session, collect:

1. **Wall-clock duration** (seconds).
2. **Uncached tokens** (`input + output`).
3. **Cache-read tokens**.
4. **Tool call breakdown**: number of `ghwf_*` calls, `read_file` spills, and `run_command` shell fallbacks (target: `0` shell fallbacks for covered workflows).
5. **Diagnostic quality**: recall of inline review threads, root-cause accuracy on CI logs, and depth of source-file inspection.
