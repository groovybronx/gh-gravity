---
name: fix-ci
description: >-
  Diagnose and fix failing GitHub Actions CI workflows using truncation-free raw
  ZIP log extraction via ghwf_ci_logs. Use when the user asks why CI failed,
  wants to debug a GitHub Actions run, or asks to fix failing checks.
---

# Fix Failing GitHub Actions CI

Diagnose GitHub Actions failures reliably without hitting `gh run view --log-failed` 64 KiB silent line truncation:

## 1. Identify the Failed Run & Jobs

1. Call `ghwf_repo_context` to confirm the active repository and branch.
2. Call `ghwf_ci_logs` with `mode: "list_runs"` (optionally filtering by `branch` and `status: "failure"`).
3. Call `ghwf_ci_logs` with `mode: "inspect_run"` and `runId` to isolate failed jobs and failed step numbers/names.

## 2. Extract Truncation-Free Failure Logs

1. Call `ghwf_ci_logs` with `mode: "fetch_failed_logs"` and `runId` (adjust `tailLines` or `jobNameFilter` if multiple jobs failed).
   - This downloads the raw run log ZIP via GitHub REST API and strips ANSI sequences in memory.
2. Inspect the `excerpt` for each failed step and check `truncatedHeadLines` if earlier context is needed.

## 3. Reproduce Locally & Fix

1. Map the stack trace or failing command to local workspace files.
2. Reproduce the failing check locally (e.g., unit test, typecheck, linter) before editing.
3. Apply the fix and re-run the local check to verify it passes cleanly before suggesting a commit/push.
