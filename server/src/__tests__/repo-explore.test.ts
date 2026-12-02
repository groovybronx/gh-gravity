import { describe, expect, it, vi } from "vitest";
import { GhRunnerError, type GhRunner } from "../gh-runner.js";
import { exploreRepo } from "../tools/repo-explore.js";

function createMockRunner(stdout: string): GhRunner {
  return {
    runGhText: vi.fn().mockResolvedValue({
      stdout,
      stderr: "",
      exitCode: 0,
    }),
    runGhBuffer: vi.fn(),
    runGitText: vi.fn(),
  };
}

describe("ghwf_repo_explore", () => {
  it("runs search_code with filters and maps matches", async () => {
    const runner = createMockRunner(
      JSON.stringify([
        {
          path: "src/index.ts",
          sha: "abc123",
          url: "https://github.com/acme/demo/blob/main/src/index.ts",
          repository: { nameWithOwner: "acme/demo" },
          textMatches: [{ fragment: "export function createServer() {}" }],
        },
      ]),
    );

    const res = await exploreRepo(runner, {
      mode: "search_code",
      query: "createServer",
      repo: "acme/demo",
      language: "typescript",
      limit: 10,
    });

    expect(runner.runGhText).toHaveBeenCalledWith(
      [
        "search",
        "code",
        "createServer",
        "--limit",
        "10",
        "--json",
        "path,repository,sha,textMatches,url",
        "-R",
        "acme/demo",
        "--language",
        "typescript",
      ],
      { cwd: undefined },
    );
    expect(res).toMatchObject({
      mode: "search_code",
      query: "createServer",
      count: 1,
      results: [
        {
          repository: "acme/demo",
          path: "src/index.ts",
          sha: "abc123",
          matches: ["export function createServer() {}"],
        },
      ],
    });
  });

  it("runs search_repos with qualifier filters without requiring query", async () => {
    const runner = createMockRunner(
      JSON.stringify([
        {
          fullName: "acme/demo",
          description: "Demo repository",
          url: "https://github.com/acme/demo",
          language: "TypeScript",
          stargazersCount: 42,
          forksCount: 5,
          isArchived: false,
          isPrivate: false,
          defaultBranch: "main",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ]),
    );

    const res = await exploreRepo(runner, {
      mode: "search_repos",
      owner: "acme",
      sort: "stars",
    });

    expect(runner.runGhText).toHaveBeenCalledWith(
      [
        "search",
        "repos",
        "--limit",
        "20",
        "--json",
        "fullName,name,owner,description,url,language,stargazersCount,forksCount,isArchived,isPrivate,defaultBranch,updatedAt",
        "--owner",
        "acme",
        "--sort",
        "stars",
      ],
      { cwd: undefined },
    );
    expect(res).toMatchObject({
      mode: "search_repos",
      count: 1,
      results: [{ fullName: "acme/demo", stars: 42 }],
    });
  });

  it("runs search_commits with repo and author filters", async () => {
    const runner = createMockRunner(
      JSON.stringify([
        {
          sha: "deadbeef",
          url: "https://github.com/acme/demo/commit/deadbeef",
          repository: { nameWithOwner: "acme/demo" },
          author: { login: "alice" },
          commit: {
            message: "fix: handle edge case",
            author: { name: "Alice", date: "2026-01-02T00:00:00Z" },
          },
        },
      ]),
    );

    const res = await exploreRepo(runner, {
      mode: "search_commits",
      query: "edge case",
      repo: "acme/demo",
      author: "alice",
    });

    expect(res).toMatchObject({
      mode: "search_commits",
      count: 1,
      results: [
        {
          repository: "acme/demo",
          sha: "deadbeef",
          author: "alice",
          message: "fix: handle edge case",
        },
      ],
    });
  });

  it("decodes base64 remote file content and paginates lines", async () => {
    const content = Buffer.from("line1\nline2\nline3\nline4", "utf8").toString(
      "base64",
    );
    const runner = createMockRunner(
      JSON.stringify({
        type: "file",
        name: "notes.txt",
        path: "docs/notes.txt",
        sha: "sha1",
        size: 23,
        html_url: "https://github.com/acme/demo/blob/dev/docs/notes.txt",
        encoding: "base64",
        content,
      }),
    );

    const res = await exploreRepo(runner, {
      mode: "read_file",
      repo: "acme/demo",
      path: "docs/notes.txt",
      ref: "feature/test",
      startLine: 2,
      maxLines: 2,
    });

    expect(runner.runGhText).toHaveBeenCalledWith(
      ["api", "/repos/acme/demo/contents/docs/notes.txt?ref=feature%2Ftest"],
      { cwd: undefined },
    );
    expect(res).toMatchObject({
      mode: "read_file",
      kind: "file",
      repository: "acme/demo",
      path: "docs/notes.txt",
      ref: "feature/test",
      startLine: 2,
      returnedLines: 2,
      totalLines: 4,
      hasMore: true,
      nextStartLine: 4,
      content: "line2\nline3",
    });
  });

  it("returns directory listing when contents API returns an array", async () => {
    const runner = createMockRunner(
      JSON.stringify([
        {
          name: "README.md",
          type: "file",
          path: "README.md",
          sha: "1",
          size: 100,
        },
        { name: "src", type: "dir", path: "src", sha: "2", size: 0 },
      ]),
    );

    const res = await exploreRepo(runner, {
      mode: "read_file",
      repo: "acme/demo",
      path: "",
    });

    expect(res).toMatchObject({
      mode: "read_file",
      kind: "directory",
      repository: "acme/demo",
      path: "/",
      totalEntries: 2,
      truncated: false,
    });
  });

  it("rejects binary remote files containing NUL bytes", async () => {
    const binaryContent = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x00, 0x01,
    ]).toString("base64");
    const runner = createMockRunner(
      JSON.stringify({
        type: "file",
        name: "logo.png",
        path: "assets/logo.png",
        sha: "sha2",
        size: 6,
        encoding: "base64",
        content: binaryContent,
      }),
    );

    await expect(
      exploreRepo(runner, {
        mode: "read_file",
        repo: "acme/demo",
        path: "assets/logo.png",
      }),
    ).rejects.toThrowError(GhRunnerError);
  });

  it("lists branches and tags in list_refs mode='all'", async () => {
    const runGhText = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          { name: "main", commit: { sha: "111" }, protected: true },
        ]),
        stderr: "",
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([{ name: "v1.0.0", commit: { sha: "222" } }]),
        stderr: "",
        exitCode: 0,
      });

    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const res = await exploreRepo(runner, {
      mode: "list_refs",
      repo: "acme/demo",
      refType: "all",
      limit: 10,
    });

    expect(res).toEqual({
      mode: "list_refs",
      repository: "acme/demo",
      refType: "all",
      branches: [{ name: "main", sha: "111", protected: true }],
      tags: [{ name: "v1.0.0", sha: "222" }],
    });
  });

  it("rejects leading-dash CLI arguments to prevent flag injection", async () => {
    const runner = createMockRunner("[]");
    await expect(
      exploreRepo(runner, {
        mode: "search_code",
        query: "hello",
        owner: "--evil-flag",
      }),
    ).rejects.toThrowError(GhRunnerError);
  });
});
