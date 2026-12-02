<div align="center">
  <img src="assets/logo.svg" alt="gh-gravity logo" width="140" />

# gh-gravity

  <p>
    <strong>Context-efficient GitHub workflows for AI coding agents.</strong><br />
    <em>Review pull requests, diagnose CI failures, and manage GitHub with explicit permission controls.</em>
  </p>

  <p>
    <a href="https://github.com/groovybronx/gh-gravity/stargazers"><img src="https://img.shields.io/github/stars/groovybronx/gh-gravity?style=for-the-badge&logo=github&color=yellow" alt="GitHub Stars"></a>
    <a href="https://github.com/groovybronx/gh-gravity/blob/main/LICENSE"><img src="https://img.shields.io/github/license/groovybronx/gh-gravity?style=for-the-badge&color=blue" alt="MIT License"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20%2B-green?style=for-the-badge&logo=node.js" alt="Node.js 20+"></a>
    <a href="https://github.com/groovybronx/gh-gravity/actions"><img src="https://img.shields.io/github/actions/workflow/status/groovybronx/gh-gravity/ci.yml?style=for-the-badge&logo=githubactions&label=CI" alt="CI Status"></a>
  </p>
</div>

`gh-gravity` is a Google Antigravity plugin that gives your AI coding agent a focused way to work with GitHub. It helps with pull request reviews, CI diagnostics, issues and discussions, and repository security alerts—while reducing unnecessary context and providing configurable controls for write operations.

It runs locally, uses your existing GitHub CLI authentication, and provides 12 composite MCP tools alongside `PreToolUse` safety hooks.

<div align="center">
  <img src="docs/assets/demo.gif" alt="gh-gravity workflow demo: pull request review and CI diagnostics" width="840" />
</div>

## Why gh-gravity?

GitHub workflows in AI coding agents can be noisy and fragile:

- **Too much context:** broad tool catalogs and raw command output can crowd out the task itself.
- **Incomplete diagnostics:** standard CLI output may omit review-thread details or truncate long CI logs.
- **Unclear write permissions:** natural-language rules alone are not a reliable boundary for state-changing operations.

`gh-gravity` combines focused, workflow-oriented MCP tools with configurable permission levels and a `PreToolUse` guard for supported GitHub operations.

## Quick start

### Requirements

- Node.js 20 or later
- GitHub CLI (`gh`) installed and authenticated
- Google Antigravity

Check your GitHub CLI authentication:

```bash
gh auth login
gh auth status
```

### Install

The MCP server is bundled in [`server/dist/index.cjs`](server/dist/index.cjs), so a normal plugin installation does not require a separate `npm install` or build step.

```bash
agy plugin install https://github.com/groovybronx/gh-gravity
```

To install from a local checkout:

```bash
git clone https://github.com/groovybronx/gh-gravity.git
cd gh-gravity
agy plugin validate . --strict
agy plugin install .
```

## Example workflows

### Review a pull request

Ask your agent:

```text
Inspect the current branch PR, analyze its diff, review unresolved inline threads, and summarize the CI status checks.
```

`gh-gravity` can retrieve paginated inline review threads, show unresolved conversations alongside relevant diff lines, summarize checks, and filter noisy diffs such as lockfiles and generated artifacts by default. Review comments, replies, thread resolution, and submitted reviews are write operations.

### Diagnose a failed CI run

```text
Diagnose the latest failed GitHub Actions workflow. Identify failing jobs and steps, extract the relevant errors, and explain the likely root cause with recommended fixes.
```

The CI workflow retrieves raw log ZIP archives in memory, extracts relevant failed-step output, removes ANSI noise, and returns bounded diagnostics. This helps avoid the 64 KiB line-truncation issue associated with `gh run view --log-failed`.

### Work with issues and discussions

```text
Find open issues related to the current bug and summarize the most relevant discussions.
```

The plugin supports searching and inspecting issues and GitHub Discussions, as well as creating, updating, commenting on, closing, and reopening issues. Write actions are governed by the configured security level.

### Inspect repository security

```text
Inspect the repository's Code Scanning, Dependabot, and Secret Scanning alerts. Summarize the most important findings.
```

Security alert inspection is read-only.

## Security model

`gh-gravity` is designed to avoid the choice between constant approval prompts for harmless reads and unrestricted write access. Permission checks run outside the model's context, through plugin configuration and `PreToolUse` hooks.

### Permission levels

Set `GHWF_SECURITY_LEVEL` in [`mcp_config.json`](mcp_config.json):

| Level                 | Read operations | MCP write operations                                      | Intended use                                  |
| :-------------------- | :-------------- | :-------------------------------------------------------- | :-------------------------------------------- |
| `force_ask` (default) | Allowed         | Prompts for every write; ignores the “Always Allow” cache | Human approval for each mutation              |
| `read_only`           | Allowed         | Hard-blocked (`READ_ONLY_BLOCKED` and `PreToolUse` deny)  | Auditing and triage of untrusted repositories |
| `ask`                 | Allowed         | Prompts and respects the “Always Allow” cache             | Trusted repositories with session approvals   |
| `allow`               | Allowed         | Allowed without a prompt                                  | Controlled or sandboxed automation            |

Unknown values fall back to `read_only`. The legacy `GHWF_READ_ONLY="true"` setting is also supported.

<p align="center">
  <img src="docs/assets/security-force-ask-prompt.png" alt="PreToolUse confirmation prompt for a gh-gravity write operation" width="760" />
  <br />
  <em>With <code>force_ask</code>, read operations run without interruption and each supported write operation requires confirmation.</em>
</p>

### Additional safeguards

The [`gh-guard.mjs`](scripts/gh-guard.mjs) `PreToolUse` hook checks supported raw `gh` commands as well as MCP operations. It handles shell pipelines, common command wrappers (`env`, `sudo`, `timeout`, `xargs`, `sh -c`), and nested command substitutions.

The guard and server include protections such as:

- Blocking credential-exposure and selected destructive commands, including `gh auth token`, `gh auth logout`, `gh repo delete`, and selected `gh ... delete` operations.
- Requiring confirmation for supported raw GitHub CLI mutations and non-`GET` `gh api` requests, including implicit `POST` requests made with fields or input.
- Blocking raw `gh run view --log` and `--log-failed` calls so CI diagnostics use `gh-gravity`'s log workflow instead.
- Running GitHub CLI subprocesses with `shell: false`, passing Markdown bodies through standard input, disabling interactive prompts and pagers, and applying output bounds and timeouts.
- Treating issue and pull request content as untrusted data, supported by [`rules/AGENTS.md`](rules/AGENTS.md) and the read-only [`pr-reviewer`](agents/pr-reviewer.md) subagent.

These controls are permission checks for supported operations; they are not a general-purpose operating-system sandbox. Review the [security rules](rules/AGENTS.md) and configure the permission level appropriate for your environment.

## Benchmarks

The benchmark suite measured the following payload reductions in specific scenarios compared with the corresponding raw GitHub CLI workflows:

| Scenario                                         | Measured payload reduction |
| :----------------------------------------------- | -------------------------: |
| Small pull request                               |                  **83.0%** |
| Large pull request (`cli/cli#14952`)             |                  **88.9%** |
| Large CI failure (22 jobs, `vitest#46571308881`) |                  **77.3%** |

![Payload volume sent to the agent](docs/assets/chart-volume.png)

Additional results from the tested scenarios:

- **7/7** inline review threads retrieved in the tested large PR scenario, compared with **0/7** using `gh pr view`.
- CI log lines longer than Go's 64 KiB `bufio.Scanner` limit survived in the tested log cases; ANSI escape codes were removed.
- **35/35** tested guardrail commands were classified as expected, with **0** false positives in that test set.

![Functional completeness and security guardrails](docs/assets/chart-completeness-security.png)

These results describe the documented test scenarios, not universal performance or security guarantees. See the [Benchmark Protocol](docs/benchmark-protocol.md) for methodology and reproducible cases.

## MCP tools

The plugin exposes 12 composite tools focused on common GitHub workflows:

| Tool                    | Purpose                                                   | Write control         |
| :---------------------- | :-------------------------------------------------------- | :-------------------- |
| `ghwf_repo_context`     | Repository, branch, remote, and active PR discovery       | Read-only             |
| `ghwf_pr_inspect`       | PR listing, metadata, reviews, and inline threads         | Read-only             |
| `ghwf_pr_diff`          | Summary and noise-filtered PR diffs                       | Read-only             |
| `ghwf_ci_logs`          | Workflow discovery, failed jobs, and CI diagnostics       | Read-only             |
| `ghwf_ci_action`        | Rerun, cancel, and dispatch workflows                     | `GHWF_SECURITY_LEVEL` |
| `ghwf_issue_search`     | Issue and discussion discovery                            | Read-only             |
| `ghwf_issue_write`      | Create, update, and manage issues                         | `GHWF_SECURITY_LEVEL` |
| `ghwf_pr_review_action` | Inline comments, replies, resolutions, and reviews        | `GHWF_SECURITY_LEVEL` |
| `ghwf_pr_write`         | PR creation and lifecycle management                      | `GHWF_SECURITY_LEVEL` |
| `ghwf_security_alerts`  | Code Scanning, Dependabot, and Secret Scanning inspection | Read-only             |
| `ghwf_api_readonly`     | Bounded read-only REST (`GET`) and GraphQL query access   | Read-only             |

## Skills and subagent

Detailed workflows are loaded on demand:

| Component                                 | Type     | Purpose                                                            |
| :---------------------------------------- | :------- | :----------------------------------------------------------------- |
| [`/pr-review`](skills/pr-review/SKILL.md) | Skill    | Structured PR review, diff analysis, and unresolved inline threads |
| [`/fix-ci`](skills/fix-ci/SKILL.md)       | Skill    | Investigates failed Actions workflows using raw ZIP logs           |
| [`/pr-create`](skills/pr-create/SKILL.md) | Skill    | Drafts and opens PRs using repository templates and standard input |
| [`pr-reviewer`](agents/pr-reviewer.md)    | Subagent | Read-only specialist for isolated, in-depth PR reviews             |

Invoke a skill in Antigravity with:

```text
/pr-review
/fix-ci
/pr-create
```

## Configuration

The MCP server configuration is defined in [`mcp_config.json`](mcp_config.json) and the hooks in [`hooks.json`](hooks.json).

```json
{
  "mcpServers": {
    "gh-gravity": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/server/dist/index.cjs"],
      "env": {
        "GHWF_SECURITY_LEVEL": "force_ask",
        "GHWF_TIMEOUT_MS": "30000"
      }
    }
  }
}
```

| Variable              | Default     | Description                                                                |
| :-------------------- | :---------- | :------------------------------------------------------------------------- |
| `GHWF_SECURITY_LEVEL` | `force_ask` | Write authorization: `read_only`, `force_ask`, `ask`, or `allow`           |
| `GHWF_TIMEOUT_MS`     | `30000`     | Maximum execution time in milliseconds for GitHub CLI and Git subprocesses |

## Development

For changes under `server/src/`, install development dependencies and run the validation suite:

```bash
npm --prefix server install
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix server test
agy plugin validate . --strict --json
```

The tests cover GitHub CLI subprocess execution, timeout and error handling, CI ZIP log extraction and long-line handling, PR inspection and diff filtering, inline review threads, `PreToolUse` decisions across security levels and shell wrappers, issue workflows, and security alert workflows.

## Documentation

- [Plugin overview](docs/plugin-overview.md) — project goals and developer pain points
- [Architecture](docs/architecture.md) — MCP tools and technical components
- [Benchmark protocol](docs/benchmark-protocol.md) — methodology and reproducible scenarios
- [Antigravity Git/GitHub analysis](docs/antigravity-git-github-analysis.md) — workflow problems and how the plugin addresses them

## Project structure

```text
gh-gravity/
├── .github/                    # CI and release workflows
├── agents/                     # Specialized subagents
├── assets/                     # Branding assets
├── docs/                       # Architecture, benchmarks, and visuals
├── rules/                      # Agent safety rules
├── scripts/                    # PreToolUse guard
├── server/                     # TypeScript MCP server
│   ├── dist/index.cjs          # Bundled standalone MCP server
│   └── src/                    # Tools and tests
├── skills/                     # On-demand workflows
├── CHANGELOG.md
├── LICENSE
├── README.md
├── hooks.json
├── mcp_config.json
├── plugin.json
└── release-please-config.json
```

## Contributing

Contributions, suggestions, and bug reports are welcome.

1. Fork the repository.
2. Create a feature branch.
3. Make your changes and add tests where appropriate.
4. Run the validation suite:

   ```bash
   npm --prefix server run typecheck && npm --prefix server run build && npm --prefix server test && agy plugin validate . --strict
   ```

5. Open a pull request. Include an updated `server/dist/index.cjs` when required by your changes.

For significant changes, open an issue first to discuss the proposal.

## Philosophy

Your AI agent should spend its intelligence solving engineering problems—not fighting its tools or bypassing safety boundaries.

- **Secure:** use explicit, deterministic permission checks for supported operations.
- **Efficient:** reduce unnecessary context and surface high-signal information.
- **Focused:** organize capabilities around real developer workflows.
- **Reliable:** handle CLI edge cases that make automation fragile.
- **Native:** reuse your existing GitHub CLI environment.

## License

`gh-gravity` is released under the MIT License. See [`LICENSE`](LICENSE) for details.

<div align="center">
  <strong>⭐ If gh-gravity improves your GitHub workflows, consider giving it a star.</strong>
  <br /><br />
  <a href="https://github.com/groovybronx/gh-gravity">GitHub Repository</a> &nbsp;·&nbsp;
  <a href="https://github.com/groovybronx/gh-gravity/issues">Report an Issue</a> &nbsp;·&nbsp;
  <a href="https://github.com/groovybronx/gh-gravity/discussions">Discussions</a>
</div>
