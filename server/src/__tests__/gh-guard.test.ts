import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateRunCommand } from "../../../scripts/gh-guard.mjs";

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
  });
});
