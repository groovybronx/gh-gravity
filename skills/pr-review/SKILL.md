---
name: pr-review
description: >-
  Review a GitHub Pull Request thoroughly using gh-gravity MCP tools, including
  unresolved inline review threads, status checks, and noise-filtered diffs. Use
  when the user asks to review a PR, inspect PR comments, or address review feedback.
---

# Pull Request Review Workflow

Follow this structured sequence to review a PR or inspect existing review feedback without exhausting context:

## 1. Resolve Repository & PR Context

1. Call `ghwf_repo_context` to detect the current repository (`owner/repo`), branch, and active PR.
2. Call `ghwf_pr_inspect` with `unresolvedOnly: true` (or `false` if full history is requested).
   - Pay special attention to `inlineReviewThreads`: each entry includes `threadId`, `path`, `line`, `isOutdated`, and a compact `diffHunk` (pass `includeFullDiffHunks: true` only if full raw hunk context is needed).
   - Check `pullRequest.statusChecks` (`failed`/`pending`/`failingChecks`) and `mergeStateStatus` for failing CI checks or merge conflicts (pass `includeAllChecks: true` only if you need the full list of passed checks).

## 2. Inspect Filtered Diff (Summary First)

1. Call `ghwf_pr_diff` with `mode: "summary"` first to see changed files, line counts, and which lockfiles/generated artifacts are filtered by default.
2. Call `ghwf_pr_diff` with `mode: "patch"` targeted per `filePath` for the files relevant to the review (use `startLine` + `maxLines` if a file patch is large).

## 3. Correlate & Draft Findings

- Read local files with `read_file` when surrounding context beyond the diff hunk is needed.
- Group findings by severity (**Blocking**, **Suggestion**, **Question**) with exact file paths and line numbers.
- If responding to or resolving inline threads, ask the user for confirmation before calling `ghwf_pr_review_action` (`reply_thread`, `resolve_thread`, or `submit_review`).
