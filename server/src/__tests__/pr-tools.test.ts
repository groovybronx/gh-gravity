import { afterEach, describe, expect, it, vi } from "vitest";
import { GhRunnerError, type GhRunner } from "../gh-runner.js";
import { assertReadOnlyGraphQl, validateRestEndpoint } from "../tools/api.js";
import {
  executePrReviewAction,
  filterDiffByFile,
  getPrDiff,
  inspectPr,
  writePullRequest,
} from "../tools/pr.js";
import { getRepoContext } from "../tools/repo.js";

describe("PR and API tools", () => {
  const originalReadOnly = process.env.GHWF_READ_ONLY;

  afterEach(() => {
    if (originalReadOnly === undefined) {
      delete process.env.GHWF_READ_ONLY;
    } else {
      process.env.GHWF_READ_ONLY = originalReadOnly;
    }
  });

  it("extracts unresolved inline GraphQL reviewThreads alongside PR metadata", async () => {
    const runner: GhRunner = {
      runGhText: vi.fn(async (args: readonly string[]) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              number: 42,
              url: "https://github.com/acme/demo/pull/42",
              title: "Feat: add cache",
              body: "Adds caching.",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              reviewDecision: "CHANGES_REQUESTED",
              author: { login: "alice" },
              baseRefName: "main",
              headRefName: "feat/cache",
              additions: 12,
              deletions: 2,
              changedFiles: 1,
              statusCheckRollup: [],
              comments: [],
              reviews: [],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "PRRT_unresolved",
                          isResolved: false,
                          isOutdated: false,
                          path: "src/cache.ts",
                          line: 18,
                          originalLine: 18,
                          diffSide: "RIGHT",
                          comments: {
                            nodes: [
                              {
                                id: "PRRC_1",
                                author: { login: "bob" },
                                body: "Handle null TTL here.",
                                createdAt: "2026-12-01T00:00:00Z",
                                diffHunk: "@@ -15,3 +15,5 @@",
                                url: "https://github.com/acme/demo/pull/42#discussion_r1",
                              },
                            ],
                          },
                        },
                        {
                          id: "PRRT_resolved",
                          isResolved: true,
                          isOutdated: true,
                          path: "src/cache.ts",
                          line: 4,
                          originalLine: 4,
                          diffSide: "RIGHT",
                          comments: { nodes: [] },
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
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      }),
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const result = await inspectPr(runner, {
      pr: "42",
      unresolvedOnly: true,
      maxThreads: 50,
    });

    expect(result.inlineReviewThreadsSummary).toEqual({
      totalThreads: 2,
      unresolvedCount: 1,
      resolvedCount: 1,
      outdatedCount: 1,
      truncatedByPagination: false,
    });
    expect(result.inlineReviewThreads).toHaveLength(1);
    expect(
      (result.inlineReviewThreads as Array<{ threadId: string }>)[0]?.threadId,
    ).toBe("PRRT_unresolved");
  });

  it("filters PR diff by filePath, passes default noise excludes, and paginates deterministically", async () => {
    const sampleDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,2 @@",
      "+export const a = 1;",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1,1 +1,2 @@",
      "+export const b = 2;",
    ].join("\n");

    expect(filterDiffByFile(sampleDiff, "src/b.ts")).toContain(
      "export const b = 2;",
    );
    expect(filterDiffByFile(sampleDiff, "src/b.ts")).not.toContain(
      "export const a = 1;",
    );

    const runGhText = vi.fn(async (_args: readonly string[]) => ({
      stdout: sampleDiff,
      stderr: "",
      exitCode: 0,
    }));

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };
    const patch = await getPrDiff(runner, {
      mode: "patch",
      includeNoise: false,
      startLine: 1,
      maxLines: 10,
    });

    expect(runGhText).toHaveBeenCalled();
    const invokedArgs = runGhText.mock.calls[0]?.[0] as string[];
    expect(invokedArgs).toContain("--exclude");
    expect(invokedArgs).toContain("package-lock.json");
    expect(patch.hasMore).toBe(false);
    expect(patch.patch).toContain("src/a.ts");
  });

  it("blocks writes when GHWF_READ_ONLY=true and passes Markdown body via stdin when allowed", async () => {
    const runGhText = vi.fn(async () => ({
      stdout: "https://github.com/acme/demo/pull/99\n",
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
      writePullRequest(runner, {
        action: "create",
        title: "Test",
        body: "Hello `world`",
      }),
    ).rejects.toThrowError(GhRunnerError);

    process.env.GHWF_READ_ONLY = "false";
    const created = await writePullRequest(runner, {
      action: "create",
      title: "Test",
      body: "Line 1\n```ts\nconst x = `ok`;\n```",
    });

    expect(created.url).toBe("https://github.com/acme/demo/pull/99");
    expect(runGhText).toHaveBeenCalledWith(
      ["pr", "create", "--title", "Test", "--body-file", "-"],
      { cwd: undefined, stdin: "Line 1\n```ts\nconst x = `ok`;\n```" },
    );
  });

  it("rejects GraphQL mutations and unsafe REST URLs in ghwf_api_readonly", () => {
    expect(() =>
      assertReadOnlyGraphQl("query { viewer { login } }"),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyGraphQl(
        "query { # mutation keyword in comment\n viewer { login } }",
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyGraphQl(
        "mutation { addComment(input: {}) { clientMutationId } }",
      ),
    ).toThrowError(GhRunnerError);

    expect(() =>
      validateRestEndpoint("https://evil.example.com/steal"),
    ).toThrowError(GhRunnerError);
    expect(() => validateRestEndpoint("/repos/../user")).toThrowError(
      GhRunnerError,
    );
    expect(validateRestEndpoint("/repos/acme/demo/releases")).toBe(
      "/repos/acme/demo/releases",
    );
  });

  it("passes repository slug positionally to gh repo view in ghwf_repo_context", async () => {
    const runGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "auth") {
        return { stdout: "Logged in", stderr: "", exitCode: 0 };
      }
      if (args[0] === "repo" && args[1] === "view") {
        expect(args).toEqual([
          "repo",
          "view",
          "acme/demo",
          "--json",
          "nameWithOwner,url,isFork,defaultBranchRef,parent",
        ]);
        return {
          stdout: JSON.stringify({
            nameWithOwner: "acme/demo",
            url: "https://github.com/acme/demo",
            isFork: false,
            defaultBranchRef: { name: "main" },
            parent: null,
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
      runGitText: vi.fn(async () => {
        throw new GhRunnerError("COMMAND_FAILED", "not a git repo", "init git");
      }),
    };

    const ctx = await getRepoContext(runner, { repo: "acme/demo" });
    expect((ctx.repository as { nameWithOwner: string }).nameWithOwner).toBe(
      "acme/demo",
    );
  });

  it("summarizes statusCheckRollup, filters empty COMMENTED reviews, and compacts diffHunk by default", async () => {
    const longHunk = Array.from(
      { length: 25 },
      (_, idx) => `+line ${idx + 1}`,
    ).join("\n");
    const runner: GhRunner = {
      runGhText: vi.fn(async (args: readonly string[]) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              number: 77,
              url: "https://github.com/acme/demo/pull/77",
              title: "Compact inspect test",
              body: "Short body",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "UNSTABLE",
              reviewDecision: "CHANGES_REQUESTED",
              author: { login: "alice" },
              baseRefName: "main",
              headRefName: "feat/compact",
              additions: 50,
              deletions: 10,
              changedFiles: 3,
              statusCheckRollup: [
                { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
                { name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                { name: "e2e", status: "IN_PROGRESS", conclusion: null },
                { context: "ci/legacy", state: "PENDING" },
              ],
              comments: [],
              reviews: [
                {
                  author: { login: "bob" },
                  state: "COMMENTED",
                  body: "",
                  submittedAt: "2026-12-01T00:00:00Z",
                },
                {
                  author: { login: "bob" },
                  state: "CHANGES_REQUESTED",
                  body: "Fix failing unit check.",
                  submittedAt: "2026-12-01T01:00:00Z",
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "PRRT_1",
                          isResolved: false,
                          isOutdated: false,
                          path: "src/app.ts",
                          line: 25,
                          originalLine: 25,
                          diffSide: "RIGHT",
                          comments: {
                            nodes: [
                              {
                                id: "PRRC_1",
                                author: { login: "bob" },
                                body: "First comment",
                                createdAt: "2026-12-01T00:00:00Z",
                                diffHunk: longHunk,
                                url: "https://github.com/acme/demo/pull/77#r1",
                              },
                              {
                                id: "PRRC_2",
                                author: { login: "alice" },
                                body: "Reply",
                                createdAt: "2026-12-01T00:05:00Z",
                                diffHunk: longHunk,
                                url: "https://github.com/acme/demo/pull/77#r2",
                              },
                            ],
                          },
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
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      }),
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const compact = await inspectPr(runner, { pr: "77" });
    const prObj = compact.pullRequest as {
      statusChecks: {
        total: number;
        passed: number;
        failed: number;
        pending: number;
        failingChecks: Array<{ name: string }>;
        pendingChecks: Array<Record<string, unknown>>;
        allChecks?: unknown[];
      };
      reviews: Array<{ state: string }>;
      totalReviews: number;
    };
    expect(prObj.statusChecks.total).toBe(4);
    expect(prObj.statusChecks.passed).toBe(1);
    expect(prObj.statusChecks.failed).toBe(1);
    expect(prObj.statusChecks.pending).toBe(2);
    expect(prObj.statusChecks.failingChecks.map((c) => c.name)).toEqual([
      "unit",
    ]);
    expect(prObj.statusChecks.allChecks).toBeUndefined();
    expect(prObj.totalReviews).toBe(2);
    expect(prObj.reviews).toHaveLength(1);
    expect(prObj.reviews[0]?.state).toBe("CHANGES_REQUESTED");

    const threads = compact.inlineReviewThreads as Array<{
      diffHunk: string;
      diffHunkTruncated?: boolean;
      comments: Array<Record<string, unknown>>;
    }>;
    expect(threads[0]?.diffHunkTruncated).toBe(true);
    expect(threads[0]?.diffHunk).toContain("+line 25");
    expect(threads[0]?.diffHunk).not.toContain("+line 1\n");
    expect(threads[0]?.comments[0]?.diffHunk).toBeUndefined();

    const full = await inspectPr(runner, {
      pr: "77",
      includeAllChecks: true,
      includeFullDiffHunks: true,
    });
    const fullPr = full.pullRequest as {
      statusChecks: { allChecks?: unknown[] };
      reviews: unknown[];
    };
    const fullThreads = full.inlineReviewThreads as Array<{
      diffHunk: string;
      diffHunkTruncated?: boolean;
    }>;
    expect(fullPr.statusChecks.allChecks).toHaveLength(4);
    expect(fullPr.reviews).toHaveLength(2);
    expect(fullThreads[0]?.diffHunkTruncated).toBeUndefined();
    expect(fullThreads[0]?.diffHunk).toBe(longHunk);
  });

  it("lists PRs with filters in mode='list' and extracts GHES hostname + accounts in ghwf_repo_context", async () => {
    const runGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "pr" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 12,
              url: "https://ghe.example.com/acme/demo/pull/12",
              title: "Feat: GHES support",
              state: "OPEN",
              isDraft: false,
              author: { login: "alice" },
              baseRefName: "main",
              headRefName: "feat/ghes",
              reviewDecision: "REVIEW_REQUIRED",
              updatedAt: "2026-12-01T00:00:00Z",
              labels: [{ name: "enhancement" }],
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "auth") {
        return {
          stdout: [
            "ghe.example.com",
            "  ✓ Logged in to ghe.example.com account alice (keyring)",
            "  - Active account: true",
            "  - Token: gho_secret_should_never_appear",
            "  ✓ Logged in to github.com account bob (keyring)",
            "  - Active account: false",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            nameWithOwner: "acme/demo",
            url: "https://ghe.example.com/acme/demo",
            isFork: false,
            defaultBranchRef: { name: "main" },
            parent: null,
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    });

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(async () => {
        throw new GhRunnerError("COMMAND_FAILED", "not a git repo", "init git");
      }),
    };

    const listed = await inspectPr(runner, {
      mode: "list",
      repo: "acme/demo",
      state: "open",
      author: "alice",
      limit: 10,
    });
    expect(listed.mode).toBe("list");
    expect(listed.count).toBe(1);
    expect(
      (listed.pullRequests as Array<{ labels: string[] }>)[0]?.labels,
    ).toEqual(["enhancement"]);

    const ctx = await getRepoContext(runner, {
      repo: "ghe.example.com/acme/demo",
    });
    expect(ctx.hostname).toBe("ghe.example.com");
    expect(ctx.accounts).toEqual([
      { host: "ghe.example.com", login: "alice", active: true },
      { host: "github.com", login: "bob", active: false },
    ]);
    expect(JSON.stringify(ctx)).not.toContain("gho_secret_should_never_appear");
  });

  it("executes all ghwf_pr_review_action and PR lifecycle actions and blocks under GHWF_READ_ONLY=true", async () => {
    const runGhText = vi.fn(async (args: readonly string[], opts) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            number: 88,
            url: "https://github.com/acme/demo/pull/88",
            headRefOid: "abc123def",
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
        const body = JSON.parse(String(opts?.stdin ?? "{}"));
        expect(body).toEqual({
          body: "Check bounds here",
          commit_id: "abc123def",
          path: "src/index.ts",
          line: 42,
          side: "RIGHT",
        });
        return {
          stdout: JSON.stringify({
            id: 555,
            html_url: "https://github.com/acme/demo/pull/88#discussion_r555",
            path: "src/index.ts",
            line: 42,
            side: "RIGHT",
            created_at: "2026-12-01T00:00:00Z",
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api" && args[1] === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        if (query.includes("addPullRequestReviewThreadReply")) {
          return {
            stdout: JSON.stringify({
              data: {
                addPullRequestReviewThreadReply: {
                  comment: {
                    id: "PRRC_9",
                    url: "https://github.com/acme/demo/pull/88#r9",
                    createdAt: "2026-12-01T00:00:00Z",
                  },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        const mutationName = query.includes("unresolveReviewThread")
          ? "unresolveReviewThread"
          : "resolveReviewThread";
        return {
          stdout: JSON.stringify({
            data: {
              [mutationName]: {
                thread: {
                  id: "PRRT_1",
                  isResolved: mutationName === "resolveReviewThread",
                },
              },
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "ok\n", stderr: "", exitCode: 0 };
    });

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    process.env.GHWF_READ_ONLY = "true";
    await expect(
      executePrReviewAction(runner, {
        action: "create_inline_comment",
        pr: "88",
        path: "src/index.ts",
        line: 42,
        body: "Check bounds here",
      }),
    ).rejects.toThrowError(GhRunnerError);

    process.env.GHWF_READ_ONLY = "false";
    const createdInline = await executePrReviewAction(runner, {
      action: "create_inline_comment",
      pr: "88",
      path: "src/index.ts",
      line: 42,
      body: "Check bounds here",
    });
    expect(createdInline.action).toBe("create_inline_comment");

    const replied = await executePrReviewAction(runner, {
      action: "reply_thread",
      threadId: "PRRT_1",
      body: "Fixed in latest commit.",
    });
    expect(replied.action).toBe("reply_thread");

    const resolved = await executePrReviewAction(runner, {
      action: "resolve_thread",
      threadId: "PRRT_1",
    });
    expect((resolved.thread as { isResolved: boolean }).isResolved).toBe(true);

    const unresolved = await executePrReviewAction(runner, {
      action: "unresolve_thread",
      threadId: "PRRT_1",
    });
    expect((unresolved.thread as { isResolved: boolean }).isResolved).toBe(
      false,
    );

    const reviewed = await executePrReviewAction(runner, {
      action: "submit_review",
      pr: "88",
      event: "APPROVE",
      body: "LGTM",
    });
    expect(reviewed.action).toBe("submit_review");

    await writePullRequest(runner, {
      action: "merge",
      pr: "88",
      mergeMethod: "squash",
      deleteBranch: true,
      body: "Squash merge body",
    });
    expect(runGhText).toHaveBeenCalledWith(
      ["pr", "merge", "88", "--squash", "--delete-branch", "--body-file", "-"],
      { cwd: undefined, stdin: "Squash merge body" },
    );

    await writePullRequest(runner, { action: "ready", pr: "88" });
    expect(runGhText).toHaveBeenCalledWith(["pr", "ready", "88"], {
      cwd: undefined,
    });

    await writePullRequest(runner, {
      action: "close",
      pr: "88",
      body: "Closing now",
    });
    expect(runGhText).toHaveBeenCalledWith(
      ["pr", "close", "88", "--comment", "Closing now"],
      { cwd: undefined },
    );
  });

  it("handles unauthenticated getRepoContext, quoted diff paths, and GHES --hostname", async () => {
    const quotedDiff = [
      'diff --git "a/my file.ts" "b/my file.ts"',
      '--- "a/my file.ts"',
      '+++ "b/my file.ts"',
      "@@ -1,1 +1,2 @@",
      "+export const x = 1;",
    ].join("\n");
    expect(filterDiffByFile(quotedDiff, "my file.ts")).toContain(
      "export const x = 1;",
    );

    const unauthRunner: GhRunner = {
      runGhText: vi.fn(async (args: readonly string[]) => {
        if (args[0] === "auth" && args[1] === "status") {
          throw new GhRunnerError(
            "AUTH_REQUIRED",
            "You are not logged into any GitHub hosts.",
            "Run gh auth login.",
          );
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      }),
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(async (args: readonly string[]) => {
        if (args[0] === "rev-parse") {
          return { stdout: "/tmp/repo\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "branch") {
          return { stdout: "main\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout: "https://github.com/acme/demo.git\n",
          stderr: "",
          exitCode: 0,
        };
      }),
    };

    const ctx = await getRepoContext(unauthRunner, {});
    expect(ctx.authenticated).toBe(false);
    expect((ctx.git as { branch: string }).branch).toBe("main");

    const ghesRunGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            number: 12,
            url: "https://ghe.example.com/acme/demo/pull/12",
            title: "GHES PR",
            body: "",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            author: { login: "alice" },
            baseRefName: "main",
            headRefName: "feat/ghes",
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            statusCheckRollup: [],
            comments: [],
            reviews: [],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    });

    await inspectPr(
      { runGhText: ghesRunGhText, runGhBuffer: vi.fn(), runGitText: vi.fn() },
      { repo: "ghe.example.com/acme/demo", pr: "12" },
    );
    const gqlCallArgs = ghesRunGhText.mock.calls[1]?.[0];
    expect(gqlCallArgs).toContain("--hostname");
    expect(gqlCallArgs).toContain("ghe.example.com");
  });
});
