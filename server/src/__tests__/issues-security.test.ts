import { afterEach, describe, expect, it, vi } from "vitest";
import { GhRunnerError, type GhRunner } from "../gh-runner.js";
import { appendRepoFlag, assertSafeCliArg } from "../mcp-utils.js";
import { runReadonlyApi, validateRestEndpoint } from "../tools/api.js";
import { searchIssues, writeIssue } from "../tools/issues.js";
import { getSecurityAlerts } from "../tools/security.js";

describe("Issues, Discussions, and Security Alerts tools", () => {
  const originalReadOnly = process.env.GHWF_READ_ONLY;

  afterEach(() => {
    if (originalReadOnly === undefined) {
      delete process.env.GHWF_READ_ONLY;
    } else {
      process.env.GHWF_READ_ONLY = originalReadOnly;
    }
  });

  it("lists and views GraphQL discussions via ghwf_issue_search(source='discussions')", async () => {
    const runGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            nameWithOwner: "acme/demo",
            url: "https://github.com/acme/demo",
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api" && args[1] === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        if (query.includes("discussion(number:")) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  discussion: {
                    number: 7,
                    title: "RFC: Plugin architecture",
                    body: "Discussion body",
                    url: "https://github.com/acme/demo/discussions/7",
                    createdAt: "2026-12-01T00:00:00Z",
                    updatedAt: "2026-12-01T01:00:00Z",
                    closed: false,
                    author: { login: "alice" },
                    category: { name: "Ideas" },
                    answer: {
                      author: { login: "bob" },
                      body: "Accepted answer",
                      createdAt: "2026-12-01T02:00:00Z",
                    },
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          author: { login: "bob" },
                          body: "Looks solid",
                          createdAt: "2026-12-01T02:00:00Z",
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                discussions: {
                  nodes: [
                    {
                      number: 7,
                      title: "RFC: Plugin architecture",
                      url: "https://github.com/acme/demo/discussions/7",
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-01T01:00:00Z",
                      closed: false,
                      author: { login: "alice" },
                      category: { name: "Ideas" },
                      comments: { totalCount: 1 },
                    },
                  ],
                },
              },
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected gh args: ${args.join(" ")}`);
    });

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const listed = await searchIssues(runner, {
      source: "discussions",
      mode: "list",
      repo: "acme/demo",
    });
    expect(listed.source).toBe("discussions");
    expect(listed.count).toBe(1);

    const viewed = await searchIssues(runner, {
      source: "discussions",
      mode: "view",
      repo: "acme/demo",
      issueNumber: 7,
    });
    expect(viewed.category).toBe("Ideas");
    expect((viewed.answer as { text: string }).text).toBe("Accepted answer");
  });

  it("writes issues via stdin and respects GHWF_READ_ONLY=true", async () => {
    const runGhText = vi.fn(async () => ({
      stdout: "https://github.com/acme/demo/issues/42\n",
      stderr: "",
      exitCode: 0,
    }));
    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    process.env.GHWF_READ_ONLY = "true";
    await expect(
      writeIssue(runner, {
        action: "create",
        title: "Bug report",
        body: "Details",
      }),
    ).rejects.toThrowError(GhRunnerError);

    process.env.GHWF_READ_ONLY = "false";
    const created = await writeIssue(runner, {
      action: "create",
      repo: "acme/demo",
      title: "Bug report",
      body: "Details with `backticks`",
      addLabels: ["bug"],
      addAssignees: ["@me"],
    });
    expect(created.url).toBe("https://github.com/acme/demo/issues/42");
    expect(runGhText).toHaveBeenCalledWith(
      [
        "issue",
        "create",
        "--title",
        "Bug report",
        "-R",
        "acme/demo",
        "--label",
        "bug",
        "--assignee",
        "@me",
        "--body-file",
        "-",
      ],
      { cwd: undefined, stdin: "Details with `backticks`" },
    );

    await writeIssue(runner, {
      action: "close",
      repo: "acme/demo",
      issueNumber: 42,
      closeReason: "completed",
    });
    expect(runGhText).toHaveBeenCalledWith(
      ["issue", "close", "42", "-R", "acme/demo", "--reason", "completed"],
      { cwd: undefined },
    );
  });

  it("aggregates security alerts and degrades gracefully when a scanner is disabled", async () => {
    const runGhText = vi.fn(async (args: readonly string[]) => {
      const endpoint = args[3] ?? "";
      if (endpoint.includes("code-scanning")) {
        return {
          stdout: JSON.stringify([
            {
              number: 1,
              state: "open",
              html_url: "https://github.com/acme/demo/security/code-scanning/1",
              created_at: "2026-12-01T00:00:00Z",
              rule: {
                id: "js/sql-injection",
                security_severity_level: "high",
                description: "SQL injection",
              },
              most_recent_instance: {
                location: { path: "src/db.ts", start_line: 14 },
              },
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (endpoint.includes("dependabot")) {
        return {
          stdout: JSON.stringify([
            {
              number: 5,
              state: "open",
              html_url: "https://github.com/acme/demo/security/dependabot/5",
              created_at: "2026-12-01T00:00:00Z",
              security_advisory: {
                ghsa_id: "GHSA-xxxx",
                severity: "critical",
                summary: "Prototype pollution",
              },
              dependency: {
                package: { name: "lodash" },
                manifest_path: "package-lock.json",
              },
              security_vulnerability: {
                first_patched_version: { identifier: "4.17.21" },
              },
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new GhRunnerError(
        "COMMAND_FAILED",
        "HTTP 403: Secret scanning is disabled on this repository.",
        "Enable secret scanning.",
      );
    });

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const res = await getSecurityAlerts(runner, {
      repo: "acme/demo",
      category: "all",
    });
    const scanners = res.scanners as Record<
      string,
      { status: string; count: number }
    >;
    expect(scanners.code_scanning?.status).toBe("ok");
    expect(scanners.code_scanning?.count).toBe(1);
    expect(scanners.dependabot?.status).toBe("ok");
    expect(scanners.dependabot?.count).toBe(1);
    expect(scanners.secret_scanning?.status).toBe("disabled_or_forbidden");
  });

  it("blocks CLI flag injection and invalid endpoints/variables in shared helpers and api tool", async () => {
    expect(() => assertSafeCliArg("--web", "pr")).toThrowError(GhRunnerError);
    expect(() => appendRepoFlag([], "-R evil/repo")).toThrowError(
      GhRunnerError,
    );
    expect(() => validateRestEndpoint("-XDELETE")).toThrowError(GhRunnerError);
    expect(() => validateRestEndpoint("repos/acme/demo")).toThrowError(
      GhRunnerError,
    );
    expect(() => validateRestEndpoint("/repos/acme/demo\nX")).toThrowError(
      GhRunnerError,
    );

    const runner: GhRunner = {
      runGhText: vi.fn(),
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };
    await expect(
      runReadonlyApi(runner, {
        kind: "graphql",
        query: "query { viewer { login } }",
        variables: { query: "mutation { evil }" },
        paginate: false,
        maxBytes: 32768,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
