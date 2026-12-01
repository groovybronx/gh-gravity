import { afterEach, describe, expect, it } from "vitest";
import {
  assertWriteAllowed,
  buildHeadlessEnv,
  classifyCommandError,
  GhRunnerError,
  isReadOnlyMode,
} from "../gh-runner.js";

describe("gh-runner", () => {
  const originalReadOnly = process.env.GHWF_READ_ONLY;

  afterEach(() => {
    if (originalReadOnly === undefined) {
      delete process.env.GHWF_READ_ONLY;
    } else {
      process.env.GHWF_READ_ONLY = originalReadOnly;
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
});
