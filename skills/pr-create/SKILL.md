---
name: pr-create
description: >-
  Create a clean GitHub Pull Request from the current branch using local git diff,
  repository PR templates, and safe stdin Markdown piping via ghwf_pr_write. Use
  when the user asks to open, draft, or update a pull request.
---

# Create or Update Pull Request

Create well-structured pull requests without interactive CLI prompts or shell escaping issues:

## 1. Gather Local & Repository Context

1. Call `ghwf_repo_context` to verify the active branch, base branch, fork configuration, and whether a PR already exists for the current branch.
2. Check local repository state (`git status`, `git log -n 10 --oneline`, and `git diff --stat` against the base branch).
3. Check if `.github/pull_request_template.md` (or `.github/PULL_REQUEST_TEMPLATE/`) exists and follow its structure if present.

## 2. Draft & Confirm

1. Draft a concise, factual title and Markdown body covering:
   - Summary of changes
   - Key files touched
   - Verification/tests actually run
2. Present the target base branch, head branch, draft status, title, and body to the user for explicit confirmation.

## 3. Publish via MCP

1. Only after user confirmation, call `ghwf_pr_write` (`action: "create"` or `"update"`).
2. Return the created PR URL directly to the user.
