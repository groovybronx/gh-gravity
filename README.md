<div align="center">
  <img src="assets/logo.svg" alt="gh-gravity logo" width="140" />

# 🚀 gh-gravity

  <p>
    <strong>GitHub workflows. Supercharged by AI. Without the token overhead.</strong><br />
    <em>The GitHub workflow engine built for Google Antigravity.</em>
  </p>

  <p>
    <a href="https://github.com/groovybronx/gh-gravity/stargazers"><img src="https://img.shields.io/github/stars/groovybronx/gh-gravity?style=for-the-badge&logo=github&color=yellow" alt="GitHub Stars"></a>
    <a href="https://github.com/groovybronx/gh-gravity/blob/main/LICENSE"><img src="https://img.shields.io/github/license/groovybronx/gh-gravity?style=for-the-badge&color=blue" alt="MIT License"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20%2B-green?style=for-the-badge&logo=node.js" alt="Node.js 20+"></a>
    <a href="https://github.com/groovybronx/gh-gravity/actions"><img src="https://img.shields.io/github/actions/workflow/status/groovybronx/gh-gravity/ci.yml?style=for-the-badge&logo=githubactions&label=CI" alt="CI Status"></a>
  </p>
</div>

`gh-gravity` gives your AI coding agent a powerful, efficient, and secure way to interact with GitHub — from reviewing pull requests and diagnosing CI failures to managing issues, discussions, and security alerts.

Powered by your local GitHub CLI, a compact pre-bundled MCP server, and purpose-built AI skills, it turns repetitive GitHub operations into streamlined, context-efficient workflows.

**Less context. Better insights. Safer automation. More time building.**

<div align="center">
  <img src="docs/assets/demo.gif" alt="gh-gravity workflow demo: PR review and CI log diagnostics" width="840" />
</div>

---

## ⚡ Why `gh-gravity`?

AI agents are becoming an essential part of modern software development. But when it comes to GitHub workflows, existing integrations often introduce unnecessary complexity.

Traditional GitHub MCP integrations can expose dozens of granular tools, inflate the agent's context window, and make even simple operations unnecessarily expensive.

Using raw CLI commands avoids some of that overhead, but introduces other problems:

- Missing inline pull request review threads.
- Truncated or incomplete GitHub Actions logs.
- Excessive noise from lockfiles and generated files.
- Fragile shell escaping and interactive terminal prompts.
- Limited protection against unintended destructive operations.

**`gh-gravity` takes a different approach.**

Instead of exposing everything, it provides a focused set of high-level GitHub tools designed around what an AI coding agent actually needs to accomplish. The result is a leaner, smarter, and more predictable GitHub integration.

> For a deep dive into recurring Antigravity Git/GitHub issues and how `gh-gravity` solves them, see [docs/antigravity-git-github-analysis.md](docs/antigravity-git-github-analysis.md).

---

## 📊 Built for efficiency

Real-world Level 1 benchmarks demonstrate substantial payload reductions compared with raw GitHub CLI workflows:

| Benchmark scenario                               | Payload reduction |
| :----------------------------------------------- | :---------------- |
| Small pull request                               | **83.0%**         |
| Large pull request (`cli/cli#14952`)             | **88.9%**         |
| Large CI failure (22 jobs, `vitest#46571308881`) | **77.3%**         |

![Payload Volume Sent to the Agent](docs/assets/chart-volume.png)

Additional benchmark results:

- **100%** inline review thread recall in the tested large PR scenario.
- **100%** security guardrail accuracy across 35 tested cases.
- **0** false positives in that security test set.

> These are measured results from the current 11-tool release, not universal performance guarantees.
> The complete methodology and test scenarios are available in the [Benchmark Protocol](docs/benchmark-protocol.md).

---

## ✨ What you can do with `gh-gravity`

### 🔍 1. Review pull requests like a pro

Give your AI agent the context it needs to understand a pull request, without flooding its context window.

- Discover and inspect pull requests.
- Retrieve inline review threads through paginated GitHub GraphQL queries.
- Identify unresolved review conversations.
- Summarize CI status checks.
- Inspect targeted, noise-filtered diffs.
- Create inline review comments on specific changed lines.
- Reply to and resolve review threads.
- Submit pull request reviews.

Your agent sees the actual review context, not just the surface-level PR conversation.

### 🛠️ 2. Diagnose CI failures without the guesswork

Stop wasting time digging through massive GitHub Actions logs. `gh-gravity` retrieves raw workflow log archives, extracts relevant failure information, and delivers bounded, focused diagnostics.

- List workflows and workflow runs.
- Inspect failed jobs and individual steps.
- Extract relevant error messages.
- Filter runner metadata and unnecessary noise (`*/system.txt`).
- Analyze large multi-job CI failures.
- Rerun failed jobs or workflows, cancel runs, and dispatch workflows.

It also bypasses the known 64 KiB line-scanning limitation encountered by `gh run view --log-failed`.

**Less log noise. More signal. Faster debugging.**

### 📝 3. Manage issues and discussions

Let your agent handle routine repository collaboration:

- Search and inspect issues.
- Explore GitHub Discussions.
- Create and update issues.
- Add comments.
- Close and reopen issues.

Markdown content is safely passed through standard input (`--body-file -`) instead of fragile shell string interpolation.

### 🔐 4. Monitor repository security

Bring important security information directly into your agent's workflow. Inspect and summarize:

- GitHub Code Scanning alerts.
- Dependabot vulnerability alerts.
- Secret Scanning alerts.

Get actionable security context without manually navigating multiple GitHub interfaces.

### 🧠 5. Work with purpose-built AI skills

`gh-gravity` doesn't just expose tools. It also provides reusable workflows that guide Antigravity through common development tasks:

| Skill                                     | What it does                                                             |
| :---------------------------------------- | :----------------------------------------------------------------------- |
| [`/pr-review`](skills/pr-review/SKILL.md) | Structured pull request review with inline thread analysis               |
| [`/fix-ci`](skills/fix-ci/SKILL.md)       | Investigates failed GitHub Actions workflows and identifies root causes  |
| [`/pr-create`](skills/pr-create/SKILL.md) | Creates clean, well-structured pull requests from current branch changes |

It also includes a dedicated read-only [`pr-reviewer`](agents/pr-reviewer.md) subagent for focused pull request analysis.

**From individual tool calls to complete development workflows.**

---

## 🏗️ Designed differently

The architecture of `gh-gravity` is built around three principles.

### 1. Minimal context footprint

Instead of registering dozens of fine-grained GitHub tools, `gh-gravity` consolidates capabilities into 11 intent-based MCP tools:

- Compact tool surface.
- Bounded API responses.
- Summary-first diff inspection.
- Automatic filtering of generated files and lockfiles.
- Progressive disclosure through on-demand skills.

Your agent spends its context budget understanding and solving problems — not carrying unnecessary tool definitions and output.

### 2. Native local execution

No Docker containers. No additional GitHub authentication setup. `gh-gravity` uses your existing local GitHub CLI installation and authenticated session:

- Pre-bundled local Node.js runtime ([server/dist/index.cjs](server/dist/index.cjs)).
- MCP over standard input/output (`stdio`).
- Existing `gh auth` credentials.
- Support for GitHub.com and GitHub Enterprise environments.

### 3. Security-first execution

Automation should be powerful without being reckless. `gh-gravity` includes multiple layers of protection:

- `shell: false` for subprocess execution.
- Explicit command argument handling.
- Disabled interactive prompts and pagers.
- Execution timeouts and bounded outputs.
- A `PreToolUse` shell guard ([scripts/gh-guard.mjs](scripts/gh-guard.mjs)).
- Protection against dangerous or truncated GitHub commands.
- Confirmation prompts for public mutations ([rules/AGENTS.md](rules/AGENTS.md)).
- Configurable security levels (`GHWF_SECURITY_LEVEL="force_ask"` by default, or `"read_only"`, `"ask"`, `"allow"`).

**Automation with guardrails, not blind execution.**

---

## 🧩 The 11 MCP tools

A focused toolset covering the essential GitHub development lifecycle:

| Tool                    | Purpose                                                     | Write Gated           |
| :---------------------- | :---------------------------------------------------------- | :-------------------- |
| `ghwf_repo_context`     | Repository, branch, remote, and active PR discovery         | No                    |
| `ghwf_pr_inspect`       | Pull request listing, metadata, reviews, and inline threads | No                    |
| `ghwf_pr_diff`          | Summary and noise-filtered pull request diffs               | No                    |
| `ghwf_ci_logs`          | Workflow discovery, failed jobs, and CI log diagnostics     | No                    |
| `ghwf_ci_action`        | Rerun, cancel, and dispatch workflows                       | `GHWF_SECURITY_LEVEL` |
| `ghwf_issue_search`     | Issue and discussion discovery                              | No                    |
| `ghwf_issue_write`      | Create, update, and manage issues                           | `GHWF_SECURITY_LEVEL` |
| `ghwf_pr_review_action` | Inline comments, replies, resolutions, and reviews          | `GHWF_SECURITY_LEVEL` |
| `ghwf_pr_write`         | Pull request creation and lifecycle management              | `GHWF_SECURITY_LEVEL` |
| `ghwf_security_alerts`  | Security alert inspection                                   | No                    |
| `ghwf_api_readonly`     | Bounded read-only REST and GraphQL access                   | No                    |

Write operations require explicit `PreToolUse` approval by default (`GHWF_SECURITY_LEVEL="force_ask"`), or are hard-blocked when set to `"read_only"`.

---

## ⚡ Get started

### Prerequisites

Before installing, make sure you have:

- **Node.js 20** or later.
- **GitHub CLI (`gh`)** installed and authenticated.
- **Google Antigravity** installed (Desktop App, IDE extension, or CLI).

Authenticate your GitHub CLI if you haven't already, then verify your session:

```bash
gh auth login
gh auth status
```

### Installation

The MCP server is pre-bundled in [server/dist/index.cjs](server/dist/index.cjs) — **no `npm install` or build step required**.

Install directly from GitHub:

```bash
agy plugin install https://github.com/groovybronx/gh-gravity
```

Or clone the repository, validate, and install locally:

```bash
git clone https://github.com/groovybronx/gh-gravity.git
cd gh-gravity
agy plugin validate . --strict
agy plugin install .
```

That's it. Your GitHub workflow engine is ready.

---

## 🚀 Try it in Antigravity

Once installed, start with one of these prompts:

- **Review a pull request**

  ```text
  Inspect the current branch PR, analyze its diff, review all unresolved inline threads and summarize the CI status checks.
  ```

- **Fix a broken CI pipeline**

  ```text
  Diagnose the latest failed GitHub Actions workflow. Identify the failing jobs, extract relevant errors and explain the root cause with recommended fixes.
  ```

- **Create a pull request** _(prompts for approval under `GHWF_SECURITY_LEVEL="force_ask"`)_

  ```text
  Analyze the current branch changes and create a clean pull request with a meaningful title, structured description and appropriate context.
  ```

- **Investigate repository security**

  ```text
  Inspect the repository's Code Scanning, Dependabot and Secret Scanning alerts. Summarize the most important findings.
  ```

You can also invoke the bundled skills directly:

```text
/pr-review
/fix-ci
/pr-create
```

---

## ⚙️ Configuration

The MCP server is configured through [mcp_config.json](mcp_config.json). Two environment variables control its execution behavior:

| Variable              | Default       | Description                                                                                                          |
| :-------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------- |
| `GHWF_SECURITY_LEVEL` | `"force_ask"` | Controls write authorization: `"read_only"` (hard block), `"force_ask"` (always prompt), `"ask"` (prompt), `"allow"` |
| `GHWF_TIMEOUT_MS`     | `"30000"`     | Maximum execution time (ms) for GitHub CLI and Git subprocesses                                                      |

### Security Levels (`GHWF_SECURITY_LEVEL`)

By default, `gh-gravity` uses **`"GHWF_SECURITY_LEVEL": "force_ask"`**, prompting for explicit approval before every GitHub write operation (`ghwf_pr_write`, `ghwf_pr_review_action`, `ghwf_issue_write`, `ghwf_ci_action`). You can customize this in [mcp_config.json](mcp_config.json):

- `"read_only"` — Hard-blocks all MCP write operations (`READ_ONLY_BLOCKED` + `PreToolUse` `deny`).
- `"force_ask"` _(default)_ — Prompts for confirmation on every write (ignores "Always Allow" cache).
- `"ask"` — Prompts for confirmation (respects "Always Allow" cache).
- `"allow"` — Permits MCP writes without a `PreToolUse` prompt (still governed by [rules/AGENTS.md](rules/AGENTS.md)).

_(Legacy `GHWF_READ_ONLY="true"` remains supported as a backward-compatible override for `"read_only"`.)_

<p align="center">
  <img src="docs/assets/security-force-ask-prompt.png" alt="PreToolUse force_ask confirmation prompt for ghwf_issue_write" width="760" />
</p>
<p align="center">
  <em>Explicit <code>PreToolUse</code> confirmation prompt under <code>GHWF_SECURITY_LEVEL="force_ask"</code> (with "Always Allow" options disabled).</em>
</p>

---

## 🧪 Testing & validation

If you are developing or modifying the MCP server under `server/src/`, install dev dependencies and run the complete validation suite:

```bash
npm --prefix server install
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix server test
agy plugin validate . --strict --json
```

The project includes tests covering:

- GitHub CLI execution and error handling.
- CI log extraction and diagnostics.
- Pull request tools and review threads.
- Shell guard security behavior.
- Issues and security alert workflows.

---

## 📚 Documentation

Want to understand what's happening under the hood?

| Document                                                                   | Description                                              |
| :------------------------------------------------------------------------- | :------------------------------------------------------- |
| [Plugin Overview](docs/plugin-overview.md)                                 | Vision, developer pain points, and value proposition     |
| [Architecture](docs/architecture.md)                                       | MCP tools, components, and technical architecture        |
| [Benchmark Protocol](docs/benchmark-protocol.md)                           | Performance methodology and reproducible test scenarios  |
| [Antigravity Git/GitHub Analysis](docs/antigravity-git-github-analysis.md) | Analysis of GitHub workflow problems and their solutions |

---

## 🏛️ Project architecture

```text
gh-gravity/
├── .github/                # CI workflows
├── agents/                 # Specialized AI subagents
│   └── pr-reviewer.md
├── assets/                 # Branding and visual assets
├── docs/                   # Technical documentation
├── rules/                  # Agent behavior and safety rules
│   └── AGENTS.md
├── scripts/                # Shell guard and utilities
│   └── gh-guard.mjs
├── server/                 # TypeScript MCP server
│   ├── dist/
│   │   └── index.cjs       # Pre-bundled standalone MCP server
│   └── src/
│       ├── tools/          # 11 composite GitHub tools
│       └── __tests__/      # Automated tests
├── skills/                 # Progressive AI workflows
│   ├── pr-review/
│   ├── fix-ci/
│   └── pr-create/
├── hooks.json
├── mcp_config.json
├── plugin.json
└── README.md
```

---

## 🤝 Contributing

Contributions, suggestions, and bug reports are welcome!

Whether you want to improve an existing workflow, add a new GitHub capability, strengthen security, or optimize token efficiency, your contributions are appreciated:

1. Fork the repository.
2. Create a feature branch.
3. Make your changes and add appropriate tests.
4. Run the validation suite (`npm --prefix server run typecheck && npm --prefix server run build && npm --prefix server test && agy plugin validate . --strict`).
5. Submit a pull request (including any updated `server/dist/index.cjs`).

For significant changes, open an issue first to discuss the proposed approach.

---

## 🗺️ Project philosophy

`gh-gravity` is built around a simple idea: **your AI agent should spend its intelligence solving engineering problems — not fighting its tools.**

We believe developer tooling should be:

- **Efficient**: Minimize unnecessary context and maximize useful information.
- **Focused**: Expose capabilities around real developer workflows.
- **Reliable**: Handle the edge cases that make automation frustrating.
- **Secure**: Keep potentially destructive operations under control.
- **Native**: Integrate with the developer's existing environment.

That's what `gh-gravity` is here to deliver.

---

## 📄 License

Released under the MIT License. See [LICENSE](LICENSE) for details.

<p align="center">
  <strong>⭐ If gh-gravity makes your Antigravity workflows better, consider giving it a star!</strong>
  <br><br>
  <a href="https://github.com/groovybronx/gh-gravity">GitHub Repository</a> &nbsp;·&nbsp;
  <a href="https://github.com/groovybronx/gh-gravity/issues">Report an Issue</a> &nbsp;·&nbsp;
  <a href="https://github.com/groovybronx/gh-gravity/discussions">Discussions</a>
  <br><br>
  <sub>Built for developers. Optimized for AI agents. Powered by GitHub CLI.</sub>
</p>
