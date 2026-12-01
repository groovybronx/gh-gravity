---
name: pr-review
description: >-
  Review a GitHub Pull Request thoroughly using gh-gravity MCP tools, including
  unresolved inline review threads, status checks, and noise-filtered diffs. Use
  when the user asks to review a PR, inspect PR comments, or address review feedback.
---

# Pull Request Review Workflow

Choose the depth that matches the user's request without exhausting context:

## 1. Resolve Repository & PR Context

1. Call `ghwf_repo_context` to detect the active repository (`owner/repo`), hostname, branch, and PR (or use `ghwf_pr_inspect` with `mode: "list"` when searching open PRs).
2. Call `ghwf_pr_inspect` (`mode: "inspect"`, `unresolvedOnly: true` or `false` if full history is requested).
   - Inspect `inlineReviewThreads`: each entry includes `threadId`, `path`, `line`, `isOutdated`, and a compact `diffHunk` (pass `includeFullDiffHunks: true` only when raw full hunk context is required).
   - Check `pullRequest.statusChecks` (`failed`/`pending`/`failingChecks`) and `mergeStateStatus` (pass `includeAllChecks: true` only when every passing check must be listed).

## 2. Inspect Filtered Diff (Quick Triage vs Deep Code Review)

1. Always call `ghwf_pr_diff` with `mode: "summary"` first to see changed files, line counts, and noise files excluded by default.
2. **Quick Triage** (when the user only asks for an overview, thread list, or check status): stop after `summary` and summarize the findings without fetching file-by-file patches.
3. **Deep Code Review** (when the user asks for a full code review): call `ghwf_pr_diff` with `mode: "patch"` targeted per relevant `filePath` (use `startLine` + `maxLines` if large) and `read_file` for surrounding local context. Optionally check `ghwf_security_alerts` before approving.

## 3. Correlate, Draft & Confirm Mutations

- Group findings by severity (**Blocking**, **Suggestion**, **Question**) with exact file paths and line numbers.
- Ask the user for explicit confirmation before calling `ghwf_pr_review_action` (`create_inline_comment`, `reply_thread`, `resolve_thread`, or `submit_review`) or `ghwf_pr_write` (`merge`, `ready`, `close`).
