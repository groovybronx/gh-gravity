# GitHub Workflow (`gh-gravity`) — Plugin Presentation & Developer Value Proposition

> [!NOTE]
> **Target Platform:** Google Antigravity (Desktop App, IDE Extension, and `agy` CLI)  
> **Runtime Dependencies:** Node.js (`>=20.0.0`) and GitHub CLI (`gh`) authenticated via `gh auth login` — **Zero Docker containers, zero manual PAT setup**.

---

## 1. Executive Summary

Developers adopting AI coding agents for GitHub workflows currently face an unsatisfactory binary choice:

1. **The official `github/github-mcp-server`** ships **43 to 93 granular tools**, injecting **34,000–55,000 tokens** of JSON schema overhead into every conversation before a single prompt is sent—consuming 25%–72% of a standard 200k context window and often requiring Docker containers that leak orphaned processes.
2. **Raw `gh` CLI execution via shell** avoids schema bloat, but exposes agents to silent truncation bugs, hanging interactive prompts, broken shell escaping on Markdown bodies, missing inline PR review threads, context floods from lockfiles, and full-privilege shell injection risks.

**`gh-gravity`** bridges this gap natively for Antigravity by pairing a **compact, security-hardened 11-tool MCP server** (wrapping the local `gh` binary with `shell: false`) with **progressive-disclosure Skills**, a dedicated **`pr-reviewer` subagent**, and a **`PreToolUse` command safety hook**.

---

## 2. How `gh-gravity` Solves Current Developer Pain Points

| Developer Pain Point                                | Root Cause in Current Solutions                                                                                                                                      | How `gh-gravity` Solves It                                                                                                                                                                                           |
| :-------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Massive Token Bloat (34k–55k tokens idle)**    | `github-mcp-server` registers 43–93 static tool schemas upfront on every turn (4x–32x higher token cost).                                                            | Consolidates capabilities into **11 composite intent-based MCP tools** (`ghwf_*`) plus **on-demand `SKILL.md` runbooks** (loaded only when invoked).                                                                 |
| **2. Docker Overhead & OAuth/PAT Friction**         | Containerized MCP servers leave orphaned Docker processes and fail silently on fine-grained PAT scopes.                                                              | Runs directly over local `stdio` via Node.js and inherits the developer's existing **`gh auth`** session (supporting `github.com` and GitHub Enterprise).                                                            |
| **3. Missing Inline PR Review Comments**            | `gh pr view --comments` only fetches top-level issue comments and silently omits line-level diff review threads.                                                     | `ghwf_pr_inspect` executes a **paginated GraphQL `reviewThreads` query**, returning `threadId`, `isResolved`, `path`, `line`, and `diffHunk` alongside checks and metadata.                                          |
| **4. Silent 64 KiB Truncation & Hangs in CI Logs**  | `gh run view --log-failed` uses Go's `bufio.Scanner` (64 KiB max line limit), silently dropping logs with `exit 0` on long lines, or stalling on large job matrices. | `ghwf_ci_logs` bypasses `gh run view --log-failed` by fetching the **raw run logs ZIP archive** via `gh api .../logs`, extracting failed steps in memory, stripping ANSI escapes, and returning bounded error tails. |
| **5. Terminal Hangs & Shell Escaping Bugs**         | Raw `gh` invocations hang on pagers (`less`), editors (`vim`), or TTY prompts, and break on Markdown quotes/backticks in bash strings.                               | Executes `gh` with `shell: false` (`spawn`), enforces `GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`, strict timeouts, and passes Markdown bodies via `stdin` (`--body-file -`).      |
| **6. Context Exhaustion on Large PR Diffs**         | `gh pr diff` dumps lockfiles (`package-lock.json`, `yarn.lock`), minified bundles, and generated files directly into LLM context.                                    | `ghwf_pr_diff` defaults to a **stat-first summary**, applies built-in `--exclude` filters for noise files, and supports targeted per-file or line-capped diff retrieval.                                             |
| **7. Wrong Repo Targeting & Prompt Injection Risk** | Generic MCP servers lose local workspace scope; unrestricted shell access exposes all user repos to malicious issue payloads.                                        | `ghwf_repo_context` auto-resolves `{owner}/{repo}` from the active git remote; writes are isolated behind `GHWF_READ_ONLY`, `zod` validation, `rules/AGENTS.md` policies, and the `PreToolUse` hook guard.           |

---

## 3. High-Level Architecture

```mermaid
flowchart TD
    classDef user fill:#1e293b,stroke:#38bdf8,color:#f8fafc
    classDef bundle fill:#0f172a,stroke:#a78bfa,color:#f8fafc
    classDef mcp fill:#064e3b,stroke:#34d399,color:#ecfdf5
    classDef guard fill:#7c2d12,stroke:#fb923c,color:#fff7ed
    classDef ext fill:#312e81,stroke:#818cf8,color:#eef2ff

    U(["Developer in Antigravity"]):::user

    subgraph AGY["Antigravity Plugin Bundle"]
        direction TB
        SK["Progressive Skills: pr-review, fix-ci, pr-create"]:::bundle
        AG["Subagent: pr-reviewer"]:::bundle
        RL["Rules: AGENTS.md (Anti-Injection & Safety)"]:::bundle
        HK["Hook: PreToolUse Guard (scripts/gh-guard.mjs)"]:::guard
    end

    subgraph SRV["ghwf MCP Server (Node.js stdio)"]
        direction TB
        TL["11 Composite Tools (zod-validated)"]:::mcp
        RN["Safe Runner (spawn, shell: false, Timeouts)"]:::guard
        ZP["In-Memory ZIP Log Extractor & Diff Filter"]:::mcp
    end

    subgraph GH["Local CLI & GitHub APIs"]
        direction TB
        BIN[("gh CLI (gh auth session)")]:::ext
        API[("GitHub REST & GraphQL APIs")]:::ext
    end

    U --> AGY
    AGY --> TL
    TL --> ZP
    TL --> RN
    ZP --> RN
    RN --> BIN
    BIN --> API
```

---

## 4. Plugin Capabilities Overview

### A. The 11 Composite MCP Tools (`ghwf_*`)

1. **`ghwf_repo_context`** — Auto-detects `owner/repo`, git remote / fork upstream, active branch, associated PR number, `gh auth` accounts, and GitHub/Enterprise `hostname`.
2. **`ghwf_pr_inspect`** — Lists/filters PRs (`mode: "list"`) or fetches complete PR context (`mode: "inspect"`): metadata, review decision, summarized `statusChecks`, general comments, and **all GraphQL `reviewThreads`** (with `isResolved` filtering and bounded `diffHunk`).
3. **`ghwf_pr_diff`** — Returns changed file statistics first, filters lockfiles/generated artifacts by default, and retrieves diffs scoped to specific files with deterministic line budgets.
4. **`ghwf_ci_logs`** — Lists workflows/runs and failed jobs; downloads raw ZIP archives via `gh api` (ignoring `*/system.txt`, bypassing the 64 KiB `bufio.Scanner` truncation bug) and extracts clean, ANSI-free or error-focused failure excerpts (`focusErrors`).
5. **`ghwf_ci_action`** — Reruns failed jobs or specific jobs, cancels runs, or triggers `workflow_dispatch` with JSON `stdin` inputs (gated by `GHWF_READ_ONLY`).
6. **`ghwf_issue_search`** — Searches and reads issues or GraphQL discussions with compact projections to prevent context bloat.
7. **`ghwf_issue_write`** — Creates, updates, comments on, closes, or reopens issues cleanly via `stdin` (`--body-file -`, gated by `GHWF_READ_ONLY`).
8. **`ghwf_pr_review_action`** — Creates new inline review comments on diff lines (`create_inline_comment`), replies to or resolves/unresolves existing threads, or submits structured reviews (gated by `GHWF_READ_ONLY`).
9. **`ghwf_pr_write`** — Manages full PR lifecycle (`create`, `update`, `close`, `reopen`, `ready`, `convert_to_draft`, `merge`) cleanly via `stdin` where supported (gated by `GHWF_READ_ONLY`).
10. **`ghwf_security_alerts`** — Consolidates Code Scanning, Dependabot, and Secret Scanning alerts in one read-only summary, gracefully handling disabled scanners.
11. **`ghwf_api_readonly`** — Controlled read-only REST (`GET`) and GraphQL query escape hatch with automatic `maxBytes` caps for edge cases not covered by the primary tools.

### B. Progressive-Disclosure Skills, Subagent & Hook Guard

- **`/pr-review`** ([`skills/pr-review/SKILL.md`](../skills/pr-review/SKILL.md)): Guides the agent to inspect context, review unresolved inline threads, inspect filtered diffs file-by-file, and draft actionable feedback.
- **`/fix-ci`** ([`skills/fix-ci/SKILL.md`](../skills/fix-ci/SKILL.md)): Diagnoses failed GitHub Actions workflows using raw ZIP log extraction, correlates stack traces to local workspace files, and verifies fixes locally before suggesting a push.
- **`/pr-create`** ([`skills/pr-create/SKILL.md`](../skills/pr-create/SKILL.md)): Summarizes local git diff/commits, checks repository PR templates, and creates a clean PR without interactive prompts.
- **`pr-reviewer`** ([`agents/pr-reviewer.md`](../agents/pr-reviewer.md)): Dedicated read-only subagent for deep, isolated PR inspections without polluting the main conversation's context.
- **`gh-command-guard`** ([`hooks.json`](../hooks.json) / [`scripts/gh-guard.mjs`](../scripts/gh-guard.mjs)): `PreToolUse` hook on `run_command` that blocks `gh run view --log`/`--log-failed`, `gh auth token`, and destructive delete commands, while requiring confirmation for raw `gh` mutations.

---

## 5. Expected Impact on Developer Experience

- **Context Efficiency:** Upfront MCP schema footprint drops from **~34k–55k tokens** down to 11 compact `ghwf_*` tool definitions, preserving context for actual code and reasoning.
- **Setup Time:** **< 30 seconds** if `gh` is already installed (`agy plugin install .`) — no Docker daemon, no manual PAT copying.
- **Reliability:** Zero silent 64 KiB log truncations, zero missing inline PR comments, zero TTY/pager hangs, and zero shell-escaping failures on Markdown payloads.
