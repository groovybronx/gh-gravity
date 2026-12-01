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

1. Call `ghwf_ci_logs` with `mode: "fetch_failed_logs"`, `runId`, and `focusErrors: true` (adjust `tailLines` or `jobNameFilter` if needed).
   - This downloads the raw run log ZIP via GitHub REST API, ignores `*/system.txt` runner metadata, strips ANSI sequences in memory, and extracts compact windows around failure markers (`##[error]`, `FAIL`, `Error:`, `AssertionError`) so large logs fit inline.
2. Re-run with `focusErrors: false` and higher `tailLines` only if broader surrounding context is required.

## 3. Reproduce Locally, Fix & Optionally Rerun

1. Map the stack trace or failing command to local workspace files.
2. Reproduce the failing check locally (e.g., unit test, typecheck, linter) before editing.
3. Apply the fix and re-run the local check to verify it passes cleanly before suggesting a commit/push.
4. For transient/flaky failures, ask user confirmation before calling `ghwf_ci_action` (`rerun_failed` or `rerun_job`).
