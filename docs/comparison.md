# Comparative Study: Antigravity With vs Without `gh-gravity`

This study contrasts running GitHub workflows in Antigravity **without `gh-gravity`** (raw `gh` CLI via `run_command`, or generic 43–93-tool GitHub MCP servers) against **with `gh-gravity`**.

---

## 1. Side-by-Side Comparison

| Dimension                    | Without `gh-gravity` (raw `gh` CLI)                                                         | With `gh-gravity`                                                                                       | Concrete Impact                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Tool schema footprint**    | `0` MCP tokens (`gh` via shell), or ~34k–55k tokens for 43–93 fine-grained GitHub MCP tools | **8 composite `ghwf_*` tools** (`10,992 B` / ~`2,748` tokens, lazy-loaded) + `1,186 B` rule             | Structured tools without generic MCP schema bloat                                                      |
| **Inline PR review threads** | `gh pr view` omits line-level review threads (`0%` recall without manual GraphQL)           | `ghwf_pr_inspect` fetches paginated GraphQL `reviewThreads` (`100%` recall)                             | Exposes `threadId`, `isResolved`, `isOutdated`, `path`, `line`, and bounded `diffHunk`                 |
| **PR diff noise control**    | `gh pr diff` dumps lockfiles and generated assets inline                                    | `ghwf_pr_diff` enforces `summary` first, then paginated `patch`, excluding 12 noise patterns by default | **`-82.3%`** payload reduction on `cli/cli#14952` (`go.sum` excluded)                                  |
| **CI failure logs**          | `gh run view --log-failed` suffers from Go's `bufio.Scanner` 64 KiB silent line truncation  | `ghwf_ci_logs` downloads raw ZIP archives via `gh api`, strips ANSI, and extracts failed jobs/steps     | Survives lines > 64 KiB (`92.2 KB` verified) and isolates failed jobs (`-84.8%` on `vitest` 22-job CI) |
| **PR creation & updates**    | `gh pr create --body` risks shell escaping issues or interactive TTY stalls                 | `ghwf_pr_write` pipes Markdown via `stdin` (`--body-file -`) with `shell: false`                        | Preserves backticks, `$(...)`, quotes, and backslashes verbatim                                        |
| **Security & governance**    | Unchecked shell `gh`; `gh api -f` silently defaults to `POST`                               | 3 layers: `PreToolUse` hook (`gh-guard.mjs`), `GHWF_READ_ONLY`, `ghwf_api_readonly`                     | `12/12` destructive/token commands denied, `15/15` mutations confirmed, `0` false positives            |
| **CLI coverage breadth**     | Full 100% `gh` command surface (`release`, `gist`, `project`, `pr merge`, `run rerun`)      | Focused on PRs, CI diagnostics, and read-only issues/API                                                | Uncovered commands remain accessible via `run_command` (gated by `gh-guard.mjs`)                       |
| **Runtime prerequisites**    | `gh` + `git` only                                                                           | `gh` + `git` + Node.js `>=20.0.0` + `server/dist` build                                                 | Requires building `server/` before installation                                                        |

---

## 2. Added Value of Each Approach

### Value Added **With** `gh-gravity`

1. **Eliminates silent CLI failure modes**: bypasses the 64 KiB line truncation bug in `gh run view --log-failed`, handles modern Actions ZIP layouts containing `*/system.txt`, disables pagers/TTY prompts (`GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`), and strips ANSI escape codes.
2. **Deterministic safety boundaries**: blocks `gh auth token`, `gh auth logout`, `gh repo delete`, `gh secret delete`, and raw `gh run view --log/--log-failed` before execution, and enforces confirmation before raw `gh` or `gh api` mutations.
3. **Structured workflows & context isolation**: ships [pr-review](../skills/pr-review/SKILL.md), [fix-ci](../skills/fix-ci/SKILL.md), [pr-create](../skills/pr-create/SKILL.md), and the read-only [pr-reviewer](../agents/pr-reviewer.md) subagent to keep large PR inspections out of the main conversation.
4. **Zero Docker / PAT overhead**: reuses your existing `gh auth login` keyring session directly.

### Value Added **Without** `gh-gravity` (Raw `gh` CLI)

1. **Zero baseline context overhead on non-GitHub tasks**: no `AGENTS.md` rule (`1,186 B`) or skill/MCP entries loaded when working strictly offline.
2. **Unrestricted access to secondary `gh` subcommands**: immediate one-liner access to `gh release`, `gh gist`, `gh codespace`, `gh project`, `gh issue create`, `gh pr merge`, and `gh run rerun` without extra schema layers.
3. **No Node.js build step**: works in minimal environments where only `git` and `gh` are installed.

---

## 3. Decision Matrix

| Scenario                                                              | Recommended Setup                                   | Rationale                                                                                               |
| --------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Daily PR reviews, inline thread resolution, PR drafting, CI debugging | **With `gh-gravity`**                               | Highest signal-to-noise ratio, faster multi-job CI diagnosis, full thread recall, and safety guardrails |
| Strictly read-only security posture / shared environments             | **With `gh-gravity` + `GHWF_READ_ONLY="true"`**     | Hard-blocks all MCP write operations while guarding shell mutations                                     |
| Advanced repository administration (`release`, `project`, `pr merge`) | **Hybrid (`gh-gravity` + confirmed `run_command`)** | `gh-gravity` handles PR/CI inspection while `gh-guard.mjs` prompts before raw shell writes              |
| Purely local coding with no GitHub interaction                        | **Disable plugin temporarily**                      | Reclaims ~`297` always-on rule tokens and lazy MCP entries                                              |

See [benchmark.md](benchmark.md) for measured numbers and charts.
