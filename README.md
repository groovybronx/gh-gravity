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

- **11 Composite MCP Tools (`ghwf_*`)**: Replaces 43–93 fine-grained GitHub MCP schemas with intent-based tools, keeping idle context overhead minimal.
- **PR Listing, Inline Threads & Lifecycle (`ghwf_pr_inspect`, `ghwf_pr_write`, `ghwf_pr_review_action`)**: Lists/filters PRs, fetches GraphQL `reviewThreads` with summarized `statusChecks` and bounded `diffHunk`, creates new inline review comments on diff lines, replies/resolves threads, and manages `create`/`update`/`ready`/`close`/`reopen`/`merge` via `stdin`.
- **Noise-Filtered PR Diffs (`ghwf_pr_diff`)**: Returns file statistics first (`mode: "summary"`) and filters lockfiles/build artifacts (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `go.sum`, `dist/**`, `build/**`, etc.) by default in `mode: "patch"`.
- **Truncation-Free CI Logs & Workflow Control (`ghwf_ci_logs`, `ghwf_ci_action`)**: Downloads raw run log ZIP archives via `gh api`, ignores `*/system.txt` runner metadata, supports error-focused extraction (`focusErrors: true`), and reruns/cancels/dispatches workflows safely—bypassing `gh run view --log-failed`'s silent 64 KiB `bufio.Scanner` truncation bug.
- **Issues, Discussions & Security Alerts (`ghwf_issue_search`, `ghwf_issue_write`, `ghwf_security_alerts`)**: Searches/inspects issues and GraphQL discussions, creates/updates/comments/closes issues via `stdin`, and summarizes Code Scanning, Dependabot, and Secret Scanning alerts.
- **Headless Safe Runner**: Executes `gh` and `git` with `shell: false`, `GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`, and safe `stdin` Markdown piping (`--body-file -`).
- **Progressive Skills & Subagent**: Ships [pr-review](skills/pr-review/SKILL.md), [fix-ci](skills/fix-ci/SKILL.md), [pr-create](skills/pr-create/SKILL.md), and the read-only [pr-reviewer](agents/pr-reviewer.md) subagent.
- **`PreToolUse` Shell Guard ([hooks.json](hooks.json))**: [scripts/gh-guard.mjs](scripts/gh-guard.mjs) inspects commands and nested `$()`/backtick subshells to block `gh run view --log`/`--log-failed`, `gh auth token`, and destructive delete commands, while prompting confirmation on raw `gh` mutations.

## Benchmarks & Documentation

Empirical two-level benchmarks (deterministic MCP vs CLI runs plus live Antigravity sessions on `Gemini 4 Carbon (Low)`) measure **82.3%–84.8% payload reduction** on PR diffs and 22-job CI failures, **100% inline review thread recall**, **101.8 s** end-to-end 22-job CI diagnosis (faster than raw `gh` at `111.7 s` with zero shell fallbacks), and **100% security guardrail accuracy** (`0` false positives).

![Payload Volume Sent to the Agent](docs/assets/chart-volume.png)

- **[Antigravity Git/GitHub Analysis](docs/antigravity-git-github-analysis.md)**: Deep-dive into recurring Antigravity Git/GitHub failures (extension breakage, keyring race conditions, Docker/PAT friction, 64 KiB CI truncation, quota bloat) and how `gh-gravity` resolves them.
- **[Plugin Overview & Value Proposition](docs/plugin-overview.md)**: Developer pain points solved and architecture overview.
- **[Architecture & Component Reference](docs/architecture.md)**: Detailed reference for all 11 `ghwf_*` tools, default payload bounds, and 3-layer security controls.
- **[Benchmark Protocol](docs/benchmark-protocol.md)**: Reproducible Level 1 (tool layer) and Level 2 (end-to-end `agy` session) evaluation methodology.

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

| Tool                    | Mode / Purpose                                                                              | Write Gated      |
| ----------------------- | ------------------------------------------------------------------------------------------- | ---------------- |
| `ghwf_repo_context`     | Auto-detect git root, branch, remotes, `hostname`, `gh auth` accounts, and active PR        | No               |
| `ghwf_pr_inspect`       | List/filter PRs (`list`) or fetch metadata, `statusChecks`, and `reviewThreads` (`inspect`) | No               |
| `ghwf_pr_diff`          | Inspect changed files (`summary`) or paginated, noise-filtered patches (`patch`)            | No               |
| `ghwf_ci_logs`          | List workflows/runs, inspect failed jobs/steps, and extract ZIP log tails (`focusErrors`)   | No               |
| `ghwf_ci_action`        | Rerun failed jobs/specific job, cancel run, or trigger `workflow_dispatch`                  | `GHWF_READ_ONLY` |
| `ghwf_issue_search`     | Search/view repository issues and GraphQL discussions with bounded comments                 | No               |
| `ghwf_issue_write`      | Create, update, comment on, close, or reopen issues via `stdin`                             | `GHWF_READ_ONLY` |
| `ghwf_pr_review_action` | Create new inline diff comments, reply/resolve threads, or submit PR reviews                | `GHWF_READ_ONLY` |
| `ghwf_pr_write`         | Manage PR lifecycle (`create`, `update`, `ready`, `close`, `reopen`, `merge`)               | `GHWF_READ_ONLY` |
| `ghwf_security_alerts`  | Summarize Code Scanning, Dependabot, and Secret Scanning alerts                             | No               |
| `ghwf_api_readonly`     | Execute bounded read-only REST (`GET`) or GraphQL queries                                   | No               |

### Bundled Skills, Rules & Subagent

- **Skills**: [skills/pr-review/SKILL.md](skills/pr-review/SKILL.md), [skills/fix-ci/SKILL.md](skills/fix-ci/SKILL.md), [skills/pr-create/SKILL.md](skills/pr-create/SKILL.md)
- **Subagent**: [agents/pr-reviewer.md](agents/pr-reviewer.md) (read-only PR review specialist)
- **Rules**: [rules/AGENTS.md](rules/AGENTS.md) (enforces MCP-first usage, anti-prompt-injection handling, and user confirmation before public writes)

## Configuration

The MCP server environment is configured in [mcp_config.json](mcp_config.json):

| Variable          | Default   | Description                                                                                                                                                 |
| ----------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GHWF_READ_ONLY`  | `"false"` | Set to `"true"` to hard-block all MCP write tools (`ghwf_pr_write`, `ghwf_pr_review_action`, `ghwf_issue_write`, `ghwf_ci_action`) with `READ_ONLY_BLOCKED` |
| `GHWF_TIMEOUT_MS` | `"30000"` | Per-command execution timeout in milliseconds for `gh` and `git` subprocesses                                                                               |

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
├── .github/
│   └── workflows/
│       └── ci.yml
├── LICENSE
├── plugin.json
├── mcp_config.json
├── hooks.json
├── README.md
├── assets/
│   └── logo.svg
├── docs/
│   ├── antigravity-git-github-analysis.md
│   ├── architecture.md
│   ├── benchmark-protocol.md
│   ├── plugin-overview.md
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
        │   ├── security.ts
        │   └── api.ts
        └── __tests__/
            ├── gh-runner.test.ts
            ├── ci-logs.test.ts
            ├── pr-tools.test.ts
            ├── gh-guard.test.ts
            └── issues-security.test.ts
```

## Contributing

Contributions are welcome. Open an issue to discuss a change, then submit a pull request.
Run `npm --prefix server run typecheck && npm --prefix server test && agy plugin validate . --strict` before pushing.

## License

Distributed under the MIT license. See [LICENSE](LICENSE) for details.
