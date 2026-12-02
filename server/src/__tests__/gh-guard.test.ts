import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateMcpWriteTool,
  evaluatePreToolUse,
  evaluateRunCommand,
  resolveSecurityLevel,
} from "../../../scripts/gh-guard.mjs";

describe("gh-guard PreToolUse hook", () => {
  it("denies raw gh run view --log and --log-failed", () => {
    const res1 = evaluateRunCommand("gh run view 12345 --log-failed");
    expect(res1.decision).toBe("deny");
    expect(res1.reason).toContain("ghwf_ci_logs");

    const res2 = evaluateRunCommand("gh run view 12345 --log");
    expect(res2.decision).toBe("deny");
  });

  it("denies destructive gh commands and token exposure", () => {
    expect(evaluateRunCommand("gh repo delete acme/demo --yes").decision).toBe(
      "deny",
    );
    expect(evaluateRunCommand("gh auth token").decision).toBe("deny");
  });

  it("asks confirmation for raw gh write mutations", () => {
    expect(
      evaluateRunCommand("gh pr create --title test --body hi").decision,
    ).toBe("ask");
    expect(
      evaluateRunCommand("gh api -X POST /repos/acme/demo/issues").decision,
    ).toBe("ask");
    expect(
      evaluateRunCommand("gh api /repos/acme/demo/issues -f title=hi").decision,
    ).toBe("ask");
  });

  it("allows safe non-gh commands and quoted strings mentioning gh", () => {
    expect(evaluateRunCommand("npm run test").decision).toBe("allow");
    expect(
      evaluateRunCommand('git commit -m "fix gh run view --log-failed bug"')
        .decision,
    ).toBe("allow");
    expect(evaluateRunCommand("gh auth status").decision).toBe("allow");
    expect(evaluateRunCommand("gh api -X GET /repos/acme/demo").decision).toBe(
      "allow",
    );
  });

  it("executes as a CLI hook via relative path and emits valid JSON decision", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const pluginRoot = path.resolve(testDir, "../../..");
    const payload = JSON.stringify({
      hookEventName: "PreToolUse",
      toolCall: {
        name: "run_command",
        args: { CommandLine: "gh auth token" },
      },
    });

    const proc = spawnSync("node", ["./scripts/gh-guard.mjs"], {
      cwd: pluginRoot,
      input: payload,
      encoding: "utf8",
    });

    expect(proc.status).toBe(0);
    const decision = JSON.parse(proc.stdout) as {
      decision: string;
      reason?: string;
    };
    expect(decision.decision).toBe("deny");
    expect(decision.reason).toContain("gh auth token");
  });

  it("catches gh commands hidden inside $() and backtick subshells while ignoring single quotes", () => {
    expect(evaluateRunCommand("echo $(gh auth token)").decision).toBe("deny");
    expect(
      evaluateRunCommand('echo "$(gh repo delete acme/demo)"').decision,
    ).toBe("deny");
    expect(
      evaluateRunCommand("out=`gh run view 99 --log-failed`").decision,
    ).toBe("deny");
    expect(evaluateRunCommand("echo $(gh pr merge 42 --squash)").decision).toBe(
      "ask",
    );
    expect(evaluateRunCommand("gh workflow run ci.yml").decision).toBe("ask");
    expect(evaluateRunCommand("echo '$(gh auth token)'").decision).toBe(
      "allow",
    );
  });

  it("handles global/value flags, wrappers, inline shells, and gh api --input", () => {
    expect(evaluateRunCommand("gh -R owner/repo pr merge 42").decision).toBe(
      "ask",
    );
    expect(evaluateRunCommand("gh pr -R owner/repo merge 42").decision).toBe(
      "ask",
    );
    expect(evaluateRunCommand("gh --repo owner/repo auth token").decision).toBe(
      "deny",
    );
    expect(
      evaluateRunCommand("gh -R owner/repo run view 123 --log-failed").decision,
    ).toBe("deny");
    expect(
      evaluateRunCommand("gh api /repos/acme/demo/issues --input payload.json")
        .decision,
    ).toBe("ask");
    expect(evaluateRunCommand("env -i gh auth token").decision).toBe("deny");
    expect(evaluateRunCommand("timeout 10 gh pr merge 1").decision).toBe("ask");
    expect(
      evaluateRunCommand('bash -c "gh repo delete acme/demo"').decision,
    ).toBe("deny");
    expect(evaluateRunCommand("gh --repo owner/repo pr view 10").decision).toBe(
      "allow",
    );
    expect(
      evaluateRunCommand("echo ok & gh pr close 123", "force_ask").decision,
    ).toBe("force_ask");
    expect(
      evaluateRunCommand("gh pr view 1 & gh issue close 2", "ask").decision,
    ).toBe("ask");
    expect(
      evaluateRunCommand("echo 'a & gh pr close 123'", "force_ask").decision,
    ).toBe("allow");
  });

  it("enforces GHWF_SECURITY_LEVEL on MCP write tools and run_command", () => {
    expect(resolveSecurityLevel({})).toBe("force_ask");
    expect(resolveSecurityLevel({ GHWF_SECURITY_LEVEL: "ask" })).toBe("ask");
    expect(resolveSecurityLevel({ GHWF_SECURITY_LEVEL: "bogus" })).toBe(
      "read_only",
    );
    expect(
      resolveSecurityLevel({
        GHWF_SECURITY_LEVEL: "allow",
        GHWF_READ_ONLY: "true",
      }),
    ).toBe("read_only");

    expect(
      evaluateMcpWriteTool(
        "ghwf_pr_write",
        { action: "merge", repo: "acme/demo" },
        "read_only",
      ).decision,
    ).toBe("deny");
    expect(
      evaluateMcpWriteTool(
        "ghwf_pr_write",
        { action: "merge", repo: "acme/demo" },
        "force_ask",
      ).decision,
    ).toBe("force_ask");
    expect(
      evaluateMcpWriteTool(
        "call_mcp_tool",
        {
          ServerName: "gh-gravity",
          ToolName: "ghwf_issue_write",
          Arguments: { action: "create" },
        },
        "ask",
      ).decision,
    ).toBe("ask");
    expect(
      evaluateMcpWriteTool(
        "call_mcp_tool",
        {
          ServerName: "gh-gravity_gh-gravity",
          ToolName: "ghwf_issue_write",
          Arguments: { action: "create" },
        },
        "force_ask",
      ).decision,
    ).toBe("force_ask");
    expect(
      evaluateMcpWriteTool(
        "call_mcp_tool",
        {
          ServerName: "other_server",
          ToolName: "ghwf_issue_write",
          Arguments: { action: "create" },
        },
        "read_only",
      ).decision,
    ).toBe("allow");
    expect(
      evaluateMcpWriteTool(
        "ghwf_ci_action",
        { action: "rerun_failed" },
        "allow",
      ).decision,
    ).toBe("allow");
    expect(
      evaluateMcpWriteTool("ghwf_pr_inspect", { mode: "inspect" }, "read_only")
        .decision,
    ).toBe("allow");

    expect(
      evaluatePreToolUse(
        {
          toolCall: {
            name: "run_command",
            args: { CommandLine: "gh pr create --title x" },
          },
        },
        "force_ask",
      ).decision,
    ).toBe("force_ask");
  });

  it("blocks shell/quote/graphql/wrapper bypasses and enforces read_only on run_command", () => {
    expect(evaluateRunCommand(`echo "' $(gh auth token) '"`).decision).toBe(
      "deny",
    );
    expect(evaluateRunCommand("(gh auth token)").decision).toBe("deny");
    expect(evaluateRunCommand('env -S "gh auth token"').decision).toBe("deny");
    expect(evaluateRunCommand('bash -xc "gh auth token"').decision).toBe(
      "deny",
    );
    expect(
      evaluateRunCommand(
        "gh api graphql -f query='mutation { addComment(input:{}) { clientMutationId } }'",
      ).decision,
    ).toBe("ask");
    expect(
      evaluateRunCommand(
        "gh api graphql -f query='mutation { addComment(input:{}) { clientMutationId } }'",
        "read_only",
      ).decision,
    ).toBe("deny");
    expect(
      evaluateRunCommand("gh api graphql -f query='query { viewer { login } }'")
        .decision,
    ).toBe("allow");
    expect(evaluateRunCommand("gh pr merge 1", "read_only").decision).toBe(
      "deny",
    );
    expect(
      evaluateMcpWriteTool(
        "gh-gravity_ghwf_pr_write",
        { action: "merge" },
        "force_ask",
      ).decision,
    ).toBe("force_ask");

    // Field alias inside query is not a top-level mutation
    expect(
      evaluateRunCommand(
        "gh api graphql -f query='query { viewer { mutation: login } }'",
      ).decision,
    ).toBe("allow");

    // Regression test for CodeQL js/redos on unterminated `"""\a\a...` inputs
    const start = Date.now();
    const pathologicalCmd = `gh api graphql -f 'query="""${"\\a".repeat(25_000)}'`;
    expect(evaluateRunCommand(pathologicalCmd).decision).toBe("allow");
    expect(Date.now() - start).toBeLessThan(200);
  });
});
