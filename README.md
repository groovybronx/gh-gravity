# gh-gravity

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin-4285F4.svg)](https://antigravity.google/)

Token-efficient Google Antigravity plugin for GitHub workflows powered by your local `gh` CLI—delivering inline PR review threads, noise-filtered diffs, truncation-free CI log diagnostics, and `PreToolUse` safety guardrails without Docker or manual PAT setup.

## Table of Contents

- [Features](#features)
- [Benchmarks & Documentation](#benchmarks--documentation)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Testing](#testing)
- [Project Structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## Features

- **8 Composite MCP Tools (`ghwf_*`)**: Replaces 43–93 fine-grained GitHub MCP schemas with intent-based tools, avoiding ~34k–55k tokens of idle context bloat.
- **Compact Inline PR Review Threads (`ghwf_pr_inspect`)**: Queries GitHub GraphQL `reviewThreads` alongside `gh pr view`, exposing `threadId`, `isResolved`, `isOutdated`, `path`, `line`, summarized `statusChecks`, and a deduplicated, bounded `diffHunk` per thread (with `includeAllChecks` and `includeFullDiffHunks` opt-ins).
- **Noise-Filtered PR Diffs (`ghwf_pr_diff`)**: Returns file statistics first (`mode: "summary"`) and filters lockfiles/build artifacts (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `go.sum`, `dist/**`, `build/**`, etc.) by default in `mode: "patch"`.
- **Truncation-Free CI Logs (`ghwf_ci_logs`)**: Downloads raw run log ZIP archives via `gh api`, ignores `*/system.txt` runner metadata when preserving top-level job logs, supports punctuation-tolerant `jobNameFilter`, and extracts failed step tails in memory—bypassing `gh run view --log-failed`'s silent 64 KiB `bufio.Scanner` line truncation bug.
- **Headless Safe Runner**: Executes `gh` and `git` with `shell: false`, `GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`, and safe `stdin` Markdown piping (`--body-file -`).
- **Progressive Skills & Subagent**: Ships [pr-review](skills/pr-review/SKILL.md), [fix-ci](skills/fix-ci/SKILL.md), [pr-create](skills/pr-create/SKILL.md), and the read-only [pr-reviewer](agents/pr-reviewer.md) subagent.
- **`PreToolUse` Shell Guard ([hooks.json](hooks.json))**: [scripts/gh-guard.mjs](scripts/gh-guard.mjs) blocks `gh run view --log`/`--log-failed`, `gh auth token`, and destructive delete commands, while prompting confirmation on raw `gh` mutations.

## Benchmarks & Documentation

Empirical two-level benchmarks (deterministic MCP vs CLI runs plus live Antigravity sessions on `Gemini 4 Carbon (Low)`) measure **82.3%–84.8% payload reduction** on PR diffs and 22-job CI failures, **100% inline review thread recall**, **101.8 s** end-to-end 22-job CI diagnosis (faster than raw `gh` at `111.7 s` with zero shell fallbacks), and **100% security guardrail accuracy** (`0` false positives).

![Payload Volume Sent to the Agent](docs/assets/chart-volume.png)

- **[Benchmark Report & Charts](docs/benchmark.md)**: Level 1 & Level 2 measurements, before/after optimization charts, and offline 64 KiB / security checks.
- **[Comparative Study](docs/comparison.md)**: Antigravity with vs without `gh-gravity`, strengths of each mode, and decision matrix.
- **[Architecture & Component Reference](docs/architecture.md)**: Detailed reference for all 8 `ghwf_*` tools, default payload bounds, and 3-layer security controls.

## Prerequisites

- **Node.js** `>=20.0.0` (declared in [server/package.json](server/package.json))
- **GitHub CLI (`gh`)** authenticated via `gh auth login`
- **Google Antigravity** (`agy` CLI or Desktop App / IDE extension)

## Installation

Build the TypeScript MCP server first, then validate and install the plugin with `agy`:

```bash
npm --prefix server install
npm --prefix server run build
agy plugin validate . --strict
agy plugin install .
```

## Usage

Once installed, start with one of the starter prompts declared in [plugin.json](plugin.json) or invoke a skill directly:

- `"Inspect the current branch PR including unresolved inline review threads"` (`/pr-review`)
- `"Diagnose the latest failed GitHub Actions workflow run and explain the root cause"` (`/fix-ci`)
- `"Create a clean pull request from the current branch changes"` (`/pr-create`)

### MCP Tools

| Tool                    | Mode / Purpose                                                                               | Write Gated      |
| ----------------------- | -------------------------------------------------------------------------------------------- | ---------------- |
| `ghwf_repo_context`     | Auto-detect git root, branch, remotes, `gh auth` status, and current-branch PR               | No               |
| `ghwf_pr_inspect`       | Fetch PR metadata, summarized `statusChecks`, reviews, comments, and GraphQL `reviewThreads` | No               |
| `ghwf_pr_diff`          | Inspect changed files (`summary`) or paginated, noise-filtered patches (`patch`)             | No               |
| `ghwf_ci_logs`          | List workflow runs, inspect failed jobs/steps, and extract raw ZIP log tails                 | No               |
| `ghwf_issue_search`     | Search issues (`list`) or inspect a single issue with bounded comments (`view`)              | No               |
| `ghwf_pr_review_action` | Reply to threads, resolve/unresolve threads, or submit PR reviews                            | `GHWF_READ_ONLY` |
| `ghwf_pr_write`         | Create or update PRs cleanly via `stdin` Markdown piping                                     | `GHWF_READ_ONLY` |
| `ghwf_api_readonly`     | Execute bounded read-only REST (`GET`) or GraphQL queries                                    | No               |

### Bundled Skills, Rules & Subagent

- **Skills**: [skills/pr-review/SKILL.md](skills/pr-review/SKILL.md), [skills/fix-ci/SKILL.md](skills/fix-ci/SKILL.md), [skills/pr-create/SKILL.md](skills/pr-create/SKILL.md)
- **Subagent**: [agents/pr-reviewer.md](agents/pr-reviewer.md) (read-only PR review specialist)
- **Rules**: [rules/AGENTS.md](rules/AGENTS.md) (enforces MCP-first usage, anti-prompt-injection handling, and user confirmation before public writes)

## Configuration

The MCP server environment is configured in [mcp_config.json](mcp_config.json):

| Variable          | Default   | Description                                                                                        |
| ----------------- | --------- | -------------------------------------------------------------------------------------------------- |
| `GHWF_READ_ONLY`  | `"false"` | Set to `"true"` to hard-block `ghwf_pr_write` and `ghwf_pr_review_action` with `READ_ONLY_BLOCKED` |
| `GHWF_TIMEOUT_MS` | `"30000"` | Per-command execution timeout in milliseconds for `gh` and `git` subprocesses                      |

## Testing

Run the TypeScript typechecker, production build, Vitest suite, and strict Antigravity plugin validation:

```bash
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix server test
agy plugin validate . --strict --json
```

## Project Structure

```text
gh-gravity/
├── LICENSE
├── plugin.json
├── mcp_config.json
├── hooks.json
├── README.md
├── assets/
│   └── logo.svg
├── docs/
│   ├── architecture.md
│   ├── benchmark.md
│   ├── comparison.md
│   └── assets/
│       ├── chart-volume.png
│       ├── chart-sessions.png
│       └── chart-completeness-security.png
├── rules/
│   └── AGENTS.md
├── agents/
│   └── pr-reviewer.md
├── skills/
│   ├── pr-review/SKILL.md
│   ├── fix-ci/SKILL.md
│   └── pr-create/SKILL.md
├── scripts/
│   └── gh-guard.mjs
└── server/
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── index.ts
        ├── gh-runner.ts
        ├── mcp-utils.ts
        ├── repo-resolver.ts
        ├── tools/
        │   ├── repo.ts
        │   ├── pr.ts
        │   ├── ci.ts
        │   ├── issues.ts
        │   └── api.ts
        └── __tests__/
            ├── gh-runner.test.ts
            ├── ci-logs.test.ts
            ├── pr-tools.test.ts
            └── gh-guard.test.ts
```

## Contributing

Contributions are welcome. Open an issue to discuss a change, then submit a pull request.
Run `npm --prefix server run typecheck && npm --prefix server test && agy plugin validate . --strict` before pushing.

## License

Distributed under the MIT license. See [LICENSE](LICENSE) for details.
