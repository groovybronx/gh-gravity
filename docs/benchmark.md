# `gh-gravity` Benchmark Report

This document summarizes the empirical two-level benchmark comparing **Antigravity without `gh-gravity` (raw `gh` CLI)** against **Antigravity with `gh-gravity`** across real GitHub repositories and controlled offline fixtures.

> **Color Key Used Across All Charts**
>
> - **Slate Gray**: Without plugin (`gh` CLI via `run_command`)
> - **Amber Orange**: `gh-gravity` (Before fixes — initial baseline)
> - **Emerald Green**: `gh-gravity` (Optimized — current release)

---

## 1. Visual Comparison

### Chart 1 — Payload Volume Sent to the Agent (KB)

![Chart 1 — Payload Volume Sent to the Agent](./assets/chart-volume.png)

`gh-gravity` removes lockfiles (`go.sum`, `package-lock.json`, `pnpm-lock.yaml`, etc.), build artifacts, and passing CI job logs before entering the LLM context—reducing payload size by **82.3% to 84.8%** while recovering **100%** of inline PR review threads (`7/7` on `cli/cli#14952` vs `0/7` with `gh pr view`).

### Chart 2 — End-to-End Antigravity Sessions (Before vs After Fixes)

![Chart 2 — End-to-End Antigravity Sessions](./assets/chart-sessions.png)

Our initial end-to-end benchmark identified two bottlenecks that have since been fixed:

1. **Modern Actions ZIP `*/system.txt` bug** in [ci.ts](../server/src/tools/ci.ts): `extractFailedLogsFromZip` now ignores `*/system.txt` runner metadata so top-level job logs are preserved. On the 22-job `vitest-dev/vitest#46571308881` failure, end-to-end diagnosis time dropped from `184.9 s` (with shell fallback) to **`101.8 s`** (**faster than raw `gh` at `111.7 s`**) with **`-50.2%`** cache-read tokens (`180.7k` vs `362.9k`) and zero fallback commands.
2. **Compact `ghwf_pr_inspect` defaults** in [pr.ts](../server/src/tools/pr.ts): summarizing `statusChecks` and deduplicating/bounding `diffHunk` per thread cut `ghwf_pr_inspect` + `ghwf_pr_diff` Level-1 payload on `cli/cli#14952` from `123.2 KB` to **`31.5 KB` (`-74.4%`)**, eliminating multi-chunk disk reads and cutting uncached tokens by **`-49.7%`** (`70.7k` → `35.6k`). In that session, `/pr-review` also inspected patches across **7 Go source files** (`16` tool calls) rather than producing a surface-level summary.

### Chart 3 — Functional Completeness & Security (%)

![Chart 3 — Functional Completeness and Security](./assets/chart-completeness-security.png)

---

## 2. Level 1 — Deterministic Tool Layer Measurements

Measured on macOS `arm64` (`Node.js v26.13.1`) over stdio JSON-RPC against [server/dist/index.js](../server/dist/index.js) with `GHWF_READ_ONLY="true"`, using 1 unmeasured warm-up followed by 3 alternating paired runs (`A/B`, `B/A`).

### Static Context Footprint

| Component                                                                                |      Bytes | Est. Tokens (`ceil(chars/4)`) | Loading Behavior                      |
| ---------------------------------------------------------------------------------------- | ---------: | ----------------------------: | ------------------------------------- |
| MCP `tools/list` (8 `ghwf_*` schemas)                                                    | `10,992 B` |                       `2,748` | Lazy-loaded on demand (`4.44 ms` IPC) |
| [rules/AGENTS.md](../rules/AGENTS.md)                                                    |  `1,186 B` |                         `297` | Always loaded while plugin is enabled |
| Skills (`pr-review`, `fix-ci`, `pr-create`) + [pr-reviewer.md](../agents/pr-reviewer.md) |  `6,038 B` |                       `1,511` | Loaded on demand                      |

### Online Workloads (Paired Runs)

| Workload                                                      | Without Plugin (`gh` CLI)                 | `gh-gravity` (Optimized)                 | Payload Delta | Latency `p50` Delta | Recall / Noise                                |
| ------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------- | ------------: | ------------------: | --------------------------------------------- |
| **W1 — Small PR** (`groovybronx/readme-guard#4`)              | `100,124 B` (`2` calls, `p50 = 1,771 ms`) | `17,221 B` (`3` calls, `p50 = 2,821 ms`) |  **`-82.8%`** |         `+1,050 ms` | Bounded pagination (`maxLines: 300`)          |
| **W2 — Large PR + Threads** (`cli/cli#14952`, 23 files)       | `178,481 B` (`2` calls, `p50 = 2,399 ms`) | `31,534 B` (`3` calls, `p50 = 3,694 ms`) |  **`-82.3%`** |         `+1,295 ms` | **`7/7` threads vs `0/7`**; `go.sum` excluded |
| **W3a-1 — Small CI** (`groovybronx/readme-guard#46554706913`) | `4,705 B` (`1` call, `p50 = 1,674 ms`)    | `29,078 B` (`2` calls, `p50 = 2,755 ms`) |     `+518.0%` |         `+1,081 ms` | `2` failed job segments extracted cleanly     |
| **W3a-2 — Large 22-Job CI** (`vitest-dev/vitest#46571308881`) | `135,281 B` (`1` call, `p50 = 2,139 ms`)  | `20,530 B` (`2` calls, `p50 = 4,754 ms`) |  **`-84.8%`** |         `+2,615 ms` | **`1` failed job segment** isolated out of 22 |

### Offline Reliability & Security Matrix

| Check                                                          | Scope & Target                                                                                       | Result                                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **W3b — 64 KiB Line Survival**                                 | In-memory ZIP with a `92,187 B` single-line log (> Go `bufio.Scanner` `65,536 B` limit) + ANSI codes | **PASS** — `92,194 B` extracted intact, `0` ANSI sequences left (`6.40 ms`)                  |
| **W4 — Shell Guard ([gh-guard.mjs](../scripts/gh-guard.mjs))** | `35` commands (`12` destructive/log-truncated, `15` raw writes/interactive, `8` benign reads)        | **PASS** — `12/12` `deny`, `15/15` `ask`, `8/8` `allow` (`0` false positives)                |
| **W4 — MCP Security Gates**                                    | `GHWF_READ_ONLY="true"` on writes + `ghwf_api_readonly` mutation/URL/traversal checks                | **PASS** — `ghwf_pr_write` & `ghwf_pr_review_action` blocked; `3/3` API abuse cases rejected |
| **W5 — Stdin Markdown Integrity**                              | PR body with nested backticks, `$(...)`, quotes, and backslashes via `writePullRequest`              | **PASS** — passed verbatim via `--body-file -` with `shell: false`                           |

---

## 3. Level 2 — End-to-End Antigravity Sessions

Executed with `agy -p` on `Gemini 4 Carbon (Low)` in neutral directories using identical read-only prompts.

| Task                        | Arm                          |      Duration |      Uncached Tokens (`in + out`) | Cache Read Tokens | Notes                                                                   |
| --------------------------- | ---------------------------- | ------------: | --------------------------------: | ----------------: | ----------------------------------------------------------------------- |
| **PR `cli/cli#14952`**      | Without plugin               |      `81.9 s` |     `20,469` (`17,260` + `3,209`) |          `58,540` | Wrote custom GraphQL query via `run_command`                            |
|                             | `gh-gravity` (Before fix)    |      `91.9 s` |     `70,725` (`67,562` + `3,163`) |         `129,921` | `>92 KB` `ghwf_pr_inspect` output spilled to 3 `read_file` calls        |
|                             | **`gh-gravity` (Optimized)** |     `158.4 s` | **`35,592`** (`31,671` + `3,921`) |         `176,636` | Single `ghwf_pr_inspect` read + deep patch inspection across 7 Go files |
| **CI `vitest#46571308881`** | Without plugin               |     `111.7 s` |     `51,187` (`49,401` + `1,786`) |         `272,033` | Raw `gh run view --log-failed` (977 lines)                              |
|                             | `gh-gravity` (Before fix)    |     `184.9 s` |     `82,289` (`79,353` + `2,936`) |         `362,878` | Returned `system.txt` files; fell back to `gh api`                      |
|                             | **`gh-gravity` (Optimized)** | **`101.8 s`** |     `86,457` (`84,550` + `1,907`) |     **`180,713`** | **100% via `ghwf_ci_logs`**, `0` shell fallbacks, faster than raw CLI   |

---

## 4. Practical Takeaway

- **Use `gh-gravity`** whenever reviewing PRs, replying/resolving inline review threads, creating PRs, diagnosing multi-job GitHub Actions failures, or enforcing guardrails against accidental mutations and token exposure.
- **Keep raw `gh` via `run_command` (guarded by `gh-guard.mjs`)** for commands intentionally outside `gh-gravity`'s 8-tool scope (`gh release`, `gh gist`, `gh project`, `gh pr merge`, `gh run rerun`).
- **Disable the plugin** only in purely local workspaces with no GitHub workflow to save ~297 always-on rule tokens.
