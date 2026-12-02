import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertWriteAllowed,
  buildHeadlessEnv,
  classifyCommandError,
  createGhRunner,
  getDefaultTimeoutMs,
  getSecurityLevel,
  GhRunnerError,
  isReadOnlyMode,
} from "../gh-runner.js";

describe("gh-runner", () => {
  const originalReadOnly = process.env.GHWF_READ_ONLY;
  const originalSecurityLevel = process.env.GHWF_SECURITY_LEVEL;

  afterEach(() => {
    if (originalReadOnly === undefined) {
      delete process.env.GHWF_READ_ONLY;
    } else {
      process.env.GHWF_READ_ONLY = originalReadOnly;
    }
    if (originalSecurityLevel === undefined) {
      delete process.env.GHWF_SECURITY_LEVEL;
    } else {
      process.env.GHWF_SECURITY_LEVEL = originalSecurityLevel;
    }
  });

  it("forces non-interactive headless environment variables", () => {
    const env = buildHeadlessEnv({
      PATH: "/usr/bin",
      GH_PAGER: "less",
      NO_COLOR: "0",
    });
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    expect(env.GH_PAGER).toBe("cat");
    expect(env.PAGER).toBe("cat");
    expect(env.NO_COLOR).toBe("1");
    expect(env.CLICOLOR).toBe("0");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.PATH).toBe("/usr/bin");
  });

  it("enforces GHWF_READ_ONLY=true cleanly", () => {
    process.env.GHWF_READ_ONLY = "false";
    expect(isReadOnlyMode()).toBe(false);
    expect(() => assertWriteAllowed("ghwf_pr_write")).not.toThrow();

    process.env.GHWF_READ_ONLY = "true";
    expect(isReadOnlyMode()).toBe(true);
    expect(() => assertWriteAllowed("ghwf_pr_write")).toThrowError(
      GhRunnerError,
    );

    try {
      assertWriteAllowed("ghwf_pr_write");
    } catch (err) {
      expect(err).toBeInstanceOf(GhRunnerError);
      expect((err as GhRunnerError).code).toBe("READ_ONLY_BLOCKED");
    }
  });

  it("classifies authentication, rate limit, and not-found errors accurately", () => {
    const authErr = classifyCommandError(
      "gh",
      "To get started with GitHub CLI, please run:  gh auth login",
      4,
    );
    expect(authErr.code).toBe("AUTH_REQUIRED");

    const rateErr = classifyCommandError(
      "gh",
      "HTTP 429: API rate limit exceeded for user",
      1,
    );
    expect(rateErr.code).toBe("RATE_LIMITED");

    const notFoundErr = classifyCommandError(
      "gh",
      "no pull requests found for branch feature/x",
      1,
    );
    expect(notFoundErr.code).toBe("NOT_FOUND");

    const genericErr = classifyCommandError(
      "git",
      "fatal: not a git repository",
      128,
    );
    expect(genericErr.code).toBe("COMMAND_FAILED");
  });

  it("rejects non-existent working directories with VALIDATION_ERROR", async () => {
    const runner = createGhRunner();
    await expect(
      runner.runGhText(["--version"], {
        cwd: "/nonexistent-gh-gravity-dir-12345",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("escalates to SIGKILL when a timed-out child ignores SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-gravity-sigkill-"));
    const fakeGh = join(dir, "gh");
    writeFileSync(
      fakeGh,
      "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n",
      "utf8",
    );
    chmodSync(fakeGh, 0o755);

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${dir}:${origPath}`;
    try {
      const runner = createGhRunner();
      await expect(
        runner.runGhText([], { timeoutMs: 100 }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
    } finally {
      process.env.PATH = origPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it("resolves GHWF_SECURITY_LEVEL tiers with fail-safe and legacy GHWF_READ_ONLY compat", () => {
    delete process.env.GHWF_READ_ONLY;
    delete process.env.GHWF_SECURITY_LEVEL;
    expect(getSecurityLevel()).toBe("force_ask");
    expect(isReadOnlyMode()).toBe(false);

    process.env.GHWF_SECURITY_LEVEL = "ask";
    expect(getSecurityLevel()).toBe("ask");
    expect(() => assertWriteAllowed("ghwf_pr_write")).not.toThrow();

    process.env.GHWF_SECURITY_LEVEL = "allow";
    expect(getSecurityLevel()).toBe("allow");

    process.env.GHWF_SECURITY_LEVEL = "invalid_tier";
    expect(getSecurityLevel()).toBe("read_only");
    expect(() => assertWriteAllowed("ghwf_pr_write")).toThrowError(
      GhRunnerError,
    );

    process.env.GHWF_SECURITY_LEVEL = "allow";
    process.env.GHWF_READ_ONLY = "true";
    expect(getSecurityLevel()).toBe("read_only");
  });

  it("handles stdin EPIPE cleanly when child exits immediately and clamps GHWF_TIMEOUT_MS", async () => {
    const origTimeout = process.env.GHWF_TIMEOUT_MS;
    process.env.GHWF_TIMEOUT_MS = "999999999999";
    expect(getDefaultTimeoutMs()).toBe(2_147_483_647);
    if (origTimeout === undefined) {
      delete process.env.GHWF_TIMEOUT_MS;
    } else {
      process.env.GHWF_TIMEOUT_MS = origTimeout;
    }

    const dir = mkdtempSync(join(tmpdir(), "gh-gravity-epipe-"));
    const fakeGh = join(dir, "gh");
    writeFileSync(fakeGh, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(fakeGh, 0o755);

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${dir}:${origPath}`;
    try {
      const runner = createGhRunner();
      await expect(
        runner.runGhText(["pr", "create"], {
          stdin: "X".repeat(256 * 1024),
        }),
      ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    } finally {
      process.env.PATH = origPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
